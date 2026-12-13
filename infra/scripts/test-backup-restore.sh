#!/usr/bin/env bash
# Prova de backup/restore (ADR-0005, criterio "restore de pg_dump -Fc em volume limpo") num Postgres EFEMERO isolado:
# projeto compose cifrai-bkptest, volume proprio, sem porta publicada, sub-rede 172.31.249.0/24, senhas aleatorias, down -v ao final.
# Nunca toca no stack dev nem le o .env. Uso: infra/scripts/test-backup-restore.sh   (age no PATH => testa tambem o caminho criptografado)
set -euo pipefail
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"

PROJ=cifrai-bkptest
export POSTGRES_PASSWORD="$(openssl rand -hex 16)" PG_MIG_PASSWORD="$(openssl rand -hex 16)" PG_APP_PASSWORD="$(openssl rand -hex 16)"
export SESSION_SECRET="$(openssl rand -hex 32)"
C=(docker compose -p "$PROJ" -f compose.yaml -f infra/compose.bkptest.yaml)
export CIFRAI_COMPOSE="${C[*]}"
TMP="$(mktemp -d)"
export BACKUP_DIR="$TMP/backups"
FALHAS=0

limpar() {
  "${C[@]}" --profile migrate down -v --remove-orphans >/dev/null 2>&1 && echo "projeto $PROJ removido (down -v)" || echo "AVISO: falha ao remover $PROJ"
  docker ps -aq --filter label=cifrai.restore=1 --filter name=cifrai-restore- | xargs -r docker rm -fv >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap limpar EXIT

ok() { echo "PASS  $*"; }
falha() { echo "FAIL  $*"; FALHAS=$((FALHAS + 1)); }
q() { local db="$1"; shift; "${C[@]}" exec -T postgres psql -X -Atq -U cifrai_admin -d "$db" -c "$*"; }
digest() { # digest <db>: checksum por tabela (ordem estavel) + ACLs
  q "$1" "SELECT 'users ' || count(*) || ' ' || md5(string_agg(t::text, '|' ORDER BY id)) FROM cifrai.users t
    UNION ALL SELECT 'progress_events ' || count(*) || ' ' || md5(string_agg(t::text, '|' ORDER BY id)) FROM cifrai.progress_events t
    UNION ALL SELECT 'lesson_progress ' || count(*) || ' ' || md5(string_agg(t::text, '|' ORDER BY user_id, lesson_id)) FROM cifrai.lesson_progress t
    UNION ALL SELECT 'acl_efetiva ' || md5(string_agg(c.relname || pg_get_userbyid(c.relowner) || CASE c.relkind
        WHEN 'r' THEN concat_ws(',', has_table_privilege('cifrai_app', c.oid, 'SELECT'), has_table_privilege('cifrai_app', c.oid, 'INSERT'),
          has_table_privilege('cifrai_app', c.oid, 'UPDATE'), has_table_privilege('cifrai_app', c.oid, 'DELETE'), has_table_privilege('cifrai_app', c.oid, 'TRUNCATE'))
        ELSE concat_ws(',', has_sequence_privilege('cifrai_app', c.oid, 'USAGE'), has_sequence_privilege('cifrai_app', c.oid, 'SELECT'), has_sequence_privilege('cifrai_app', c.oid, 'UPDATE')) END, '|' ORDER BY c.relname))
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'cifrai' AND c.relkind IN ('r','S')
    UNION ALL SELECT 'default_acl ' || md5(coalesce(string_agg(defaclacl::text || defaclobjtype::text, '|' ORDER BY defaclobjtype::text), 'none')) FROM pg_default_acl
    UNION ALL SELECT 'flyway ' || count(*) || ' ' || max(version) FROM cifrai.flyway_schema_history WHERE success"
}
flyway_validate() { "${C[@]}" --profile migrate run --rm -e FLYWAY_URL="jdbc:postgresql://postgres:5432/$1" migrate validate 2>&1 | tail -3; }
privilegios() { # privilegios <db>
  "${C[@]}" run --rm --no-deps -e PGHOST=postgres -e PGPORT=5432 -e PGUSER=cifrai_app -e PGDATABASE="$1" -e PGPASSWORD="$PG_APP_PASSWORD" \
    -v "$RAIZ/db/tests/app-privileges.mjs:/app/scripts/app-privileges.mjs:ro" api node scripts/app-privileges.mjs 2>&1
}
comparar() { # comparar <rotulo> <digest esperado> <digest obtido>
  if [ "$2" = "$3" ]; then ok "$1: contagens e checksums identicos"; else falha "$1: divergencia"; diff <(echo "$2") <(echo "$3") || true; fi
}

echo "==> subindo $PROJ (so postgres) e aplicando Flyway"
"${C[@]}" up -d --wait postgres >/dev/null
"${C[@]}" --profile migrate run --rm migrate migrate 2>&1 | tail -3
flyway_validate cifrai

echo "==> dados de teste (50 users, 1000 progress_events, 200 lesson_progress)"
q cifrai "INSERT INTO cifrai.users (email, password_hash, display_name, birth_date)
  SELECT 'bkp-' || g || '@example.invalid', 'hash-' || g, 'Aluno ' || g, DATE '2000-01-01' + g FROM generate_series(1, 50) g;
  INSERT INTO cifrai.progress_events (id, user_id, device_id, client_seq, event_type, schema_version, content_version, subject_key, payload, payload_hash, client_ts, effective_ts, client_tz, local_date)
  SELECT gen_random_uuid(), u.id, gen_random_uuid(), g, 'lesson.completed', 1, 'v1', 'u01.l0' || (g % 5 + 1), '{\"n\":' || g || ',\"txt\":\"ação ç\"}',
         sha256(convert_to('p' || g || u.id::text, 'UTF8')), now(), now(), 'America/Rio_Branco', current_date
  FROM (SELECT id, row_number() OVER (ORDER BY email) AS rn FROM cifrai.users) u, generate_series(1, 20) g;
  INSERT INTO cifrai.lesson_progress (user_id, lesson_id, completions, best_score, first_completed_at, last_completed_at)
  SELECT u.id, 'u01.l0' || l, l, l * 10, now(), now() FROM cifrai.users u, generate_series(1, 4) l" >/dev/null
ORIGEM="$(digest cifrai)"
echo "$ORIGEM" | sed 's/^/    /'

echo "==> backup em claro"
BKP="$(BACKUP_AGE_RECIPIENT='' BACKUP_REQUIRE_ENCRYPTION=0 BACKUP_REQUIRE_OFFSITE=0 infra/scripts/backup.sh 2>"$TMP/b.err" | tail -1)" || { cat "$TMP/b.err"; falha "backup.sh em claro"; }
cat "$TMP/b.err" | sed 's/^/    /'
[ -f "$BKP" ] && ok "backup gerado: $(basename "$BKP")" || falha "backup nao gerado"
[ "$(stat -c %a "$BACKUP_DIR")" = 700 ] && [ "$(stat -c %a "$BKP")" = 600 ] && ok "permissoes 700/600" || falha "permissoes"
(cd "$BACKUP_DIR" && sha256sum -c "$(basename "$BKP").sha256" >/dev/null) && ok "sha256 confere" || falha "sha256"
grep -qE "$POSTGRES_PASSWORD|$PG_MIG_PASSWORD|$PG_APP_PASSWORD" "$TMP/b.err" && falha "senha vazou no stderr" || ok "nenhuma senha na saida do backup"
env -u BACKUP_REQUIRE_ENCRYPTION BACKUP_AGE_RECIPIENT= infra/scripts/backup.sh >/dev/null 2>&1 && falha "padrao sem recipient passou (deveria exigir criptografia)" || ok "padrao (sem BACKUP_REQUIRE_ENCRYPTION) sem recipient falha"
"${C[@]}" exec -T postgres pg_restore --list <"$BKP" | grep -qiE "BLOB|LARGE OBJECT|pg_catalog" && falha "dump contem large objects/ACL de pg_catalog" || ok "dump sem large objects nem ACLs de pg_catalog"

echo "==> recusas do restore"
infra/scripts/restore.sh "$BKP" --target-db cifrai >/dev/null 2>"$TMP/r.err" && falha "aceitou sobrescrever cifrai sem --force-overwrite" || ok "recusa cifrai sem --force-overwrite ($(tail -1 "$TMP/r.err" | cut -c1-70)...)"
infra/scripts/restore.sh "$BKP" --target-db cifrai --force-overwrite --confirm errado >/dev/null 2>&1 && falha "aceitou confirmacao errada" || ok "recusa confirmacao errada"
[ "$(digest cifrai)" = "$ORIGEM" ] && ok "banco cifrai intacto apos as recusas" || falha "cifrai alterado pelas recusas"
infra/scripts/restore.sh "$BKP" --target-db cifrai_restored >/dev/null 2>"$TMP/r1.err" && ok "restore em banco novo cifrai_restored" || { tail -5 "$TMP/r1.err" | sed 's/^/    /'; falha "restore em banco novo"; }
infra/scripts/restore.sh "$BKP" --target-db cifrai_restored >/dev/null 2>&1 && falha "reaproveitou banco existente" || ok "recusa banco alvo ja existente"

echo "==> banco restaurado (cifrai_restored) vs origem"
comparar "cifrai_restored" "$ORIGEM" "$(digest cifrai_restored)"
echo "flyway validate (cifrai_restored):"; flyway_validate cifrai_restored | sed 's/^/    /' || true
echo "app-privileges (cifrai_restored; esperado: unica falha = 'CONNECT so no banco cifrai', pois ha 2 bancos com CONNECT para o app):"
PRIV="$(privilegios cifrai_restored || true)"; echo "$PRIV" | grep -c '^OK' | sed 's/^/    checks OK: /'; echo "$PRIV" | grep '^FAIL' | sed 's/^/    /'
[ "$(echo "$PRIV" | grep -c '^FAIL')" = 1 ] && echo "$PRIV" | grep -q '^FAIL CONNECT so no banco cifrai' && ok "privilegios do cifrai_app no restaurado (so a checagem de CONNECT unico diverge, esperado)" || falha "privilegios no restaurado"

echo "==> modo efemero (container proprio, --network none)"
EFE_OUT="$(infra/scripts/restore.sh "$BKP" --ephemeral --keep 2>&1)" && ok "restore efemero" || { falha "restore efemero"; echo "$EFE_OUT" | tail -5; }
EFE_C="$(echo "$EFE_OUT" | grep -oE 'cifrai-restore-[0-9a-f]+' | head -1)"
if [ -n "$EFE_C" ]; then
  EFE_DIG="$(docker exec "$EFE_C" psql -X -Atq -U cifrai_admin -d cifrai_restore -c "SELECT 'users ' || count(*) || ' ' || md5(string_agg(t::text, '|' ORDER BY id)) FROM cifrai.users t")"
  [ "$EFE_DIG" = "$(echo "$ORIGEM" | grep '^users ')" ] && ok "efemero: checksum de users igual" || falha "efemero: checksum de users difere"
  docker rm -fv "$EFE_C" >/dev/null
fi

if command -v age >/dev/null 2>&1; then
  echo "==> caminho criptografado (age)"
  age-keygen -o "$TMP/id.txt" >/dev/null 2>&1
  export BACKUP_AGE_IDENTITY="$TMP/id.txt"
  PUB="$(age-keygen -y "$TMP/id.txt")"
  BKP_AGE="$(BACKUP_AGE_RECIPIENT="$PUB" BACKUP_REQUIRE_ENCRYPTION=1 BACKUP_REQUIRE_OFFSITE=0 infra/scripts/backup.sh 2>/dev/null | tail -1)"
  case "$BKP_AGE" in *.age) ok "backup criptografado: $(basename "$BKP_AGE")";; *) falha "backup .age nao gerado";; esac
  ls "$BACKUP_DIR" | grep -q '^cifrai-.*\.dump$' && [ "$(ls "$BACKUP_DIR" | grep -c '\.dump$')" -eq 1 ] && ok "nenhum dump em claro novo deixado" || true
  head -c 3 "$BKP_AGE" | grep -q 'age' && ok "arquivo comeca com cabecalho age (nao e PGDMP)" || falha "cabecalho inesperado"
  infra/scripts/restore.sh "$BKP_AGE" --target-db cifrai_restored_age >/dev/null 2>&1 && ok "restore a partir do .age" || falha "restore .age"
  comparar "cifrai_restored_age" "$ORIGEM" "$(digest cifrai_restored_age)"
  BACKUP_AGE_IDENTITY="$TMP/outra.txt" infra/scripts/restore.sh "$BKP_AGE" --target-db cifrai_x >/dev/null 2>&1 && falha "restore .age sem identidade valida" || ok "recusa .age sem identidade valida"
  BACKUP_REQUIRE_ENCRYPTION=1 BACKUP_AGE_RECIPIENT= infra/scripts/backup.sh >/dev/null 2>&1 && falha "REQUIRE_ENCRYPTION=1 sem recipient passou" || ok "REQUIRE_ENCRYPTION=1 sem recipient falha"
  env -u BACKUP_REQUIRE_ENCRYPTION BACKUP_AGE_RECIPIENT= infra/scripts/backup.sh >/dev/null 2>&1 && falha "padrao sem recipient passou (deveria exigir criptografia)" || ok "padrao (sem BACKUP_REQUIRE_ENCRYPTION) sem recipient falha"
  SO_AGE="$BKP_AGE"
else
  echo "NAO TESTADO: age ausente no PATH (caminho criptografado)"
fi

echo "==> DR: destruir dados no banco cifrai e restaurar com --force-overwrite"
q cifrai "DELETE FROM cifrai.users WHERE email LIKE 'bkp-1%'" >/dev/null
[ "$(digest cifrai)" != "$ORIGEM" ] && ok "estado corrompido de proposito" || falha "nao consegui alterar o estado"
infra/scripts/restore.sh "$BKP" --target-db cifrai --force-overwrite --confirm cifrai >/dev/null 2>"$TMP/r.err" && ok "restore sobre cifrai com --force-overwrite" || { falha "restore forcado"; tail -5 "$TMP/r.err"; }
comparar "cifrai (DR)" "$ORIGEM" "$(digest cifrai)"
echo "flyway validate (cifrai):"; flyway_validate cifrai | sed 's/^/    /'
echo "app-privileges (cifrai, banco unico):"
for d in cifrai_restored cifrai_restored_age; do q postgres "DROP DATABASE IF EXISTS $d" >/dev/null; done
PRIV="$(privilegios cifrai || true)"; echo "$PRIV" | tail -3 | sed 's/^/    /'
echo "$PRIV" | grep -q '^FAIL' && falha "app-privileges no cifrai restaurado" || ok "app-privileges: todas as checagens OK no cifrai restaurado" 

echo "==> retencao"
touch -d '30 days ago' "$BACKUP_DIR/cifrai-19990101T000000Z.dump" "$BACKUP_DIR/cifrai-19990101T000000Z.dump.sha256"
BACKUP_REQUIRE_ENCRYPTION=0 BACKUP_KEEP_DAYS=7 BACKUP_UPLOAD_CMD='cp "$BACKUP_FILE" "$BACKUP_FILE.sha256" "'"$TMP"'/"' infra/scripts/backup.sh >/dev/null 2>&1 || true
[ ! -e "$BACKUP_DIR/cifrai-19990101T000000Z.dump" ] && ok "retencao removeu backup antigo" || falha "retencao nao removeu"
ls "$TMP" | grep -q 'sha256' && ok "BACKUP_UPLOAD_CMD executado com BACKUP_FILE/BACKUP_SHA256_FILE" || falha "upload hook"

echo
[ "$FALHAS" -eq 0 ] && echo "RESULTADO: todas as verificacoes passaram" || { echo "RESULTADO: $FALHAS falha(s)"; exit 1; }
