#!/usr/bin/env bash
# Restaura um dump do CifrAI (pg_dump -Fc, opcionalmente .age) num ALVO EXPLICITO.
# Uso:
#   restore.sh <dump> [--ephemeral]                      (padrao) Postgres descartavel em container proprio, sem rede/porta
#   restore.sh <dump> --target-db NOME                   banco NOVO NOME dentro do servico postgres do compose
#   restore.sh <dump> --target-db cifrai --force-overwrite [--confirm cifrai]
#                                                         SUBSTITUI o banco do stack (DROP DATABASE ... WITH (FORCE))
# Opcoes: --keep (ephemeral: nao remove o container ao final)
# Variaveis: CIFRAI_COMPOSE (como no backup.sh), BACKUP_AGE_IDENTITY (arquivo de identidade age, para .age)
#
# Papel: o restore roda como cifrai_mig (dono do banco alvo; sem superusuario). cifrai_admin so cria/derruba o banco e
# reaplica o que o dump NAO carrega: CONNECT do cifrai_app, REVOKE de PUBLIC e o search_path do cifrai_mig no banco.
# Os GRANTs de tabela/sequence e os ALTER DEFAULT PRIVILEGES vem dentro do dump (ACLs) e ficam coerentes com cifrai_mig como dono.
# Papeis (cifrai_mig/cifrai_app) NAO estao no dump: precisam existir no destino (o init do compose os cria em volume vazio).
set -euo pipefail
umask 077

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"

die() { echo "ERRO: $*" >&2; exit 1; }
uso() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; }

DUMP=""; ALVO=""; MODO="ephemeral"; FORCE=0; CONFIRM=""; KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help) uso; exit 0 ;;
    --ephemeral) MODO="ephemeral" ;;
    --target-db) [ $# -ge 2 ] || die "--target-db exige um nome"; ALVO="$2"; MODO="compose"; shift ;;
    --force-overwrite) FORCE=1 ;;
    --confirm) [ $# -ge 2 ] || die "--confirm exige um nome"; CONFIRM="$2"; shift ;;
    --keep) KEEP=1 ;;
    -*) die "opcao desconhecida: $1 (use --help)" ;;
    *) [ -z "$DUMP" ] || die "mais de um dump informado"; DUMP="$1" ;;
  esac
  shift
done
[ -n "$DUMP" ] || { uso >&2; exit 2; }
[ -f "$DUMP" ] || die "dump nao encontrado: $DUMP"

if [ "$MODO" = "compose" ]; then
  [[ "$ALVO" =~ ^[a-z][a-z0-9_]{0,62}$ ]] || die "nome de banco invalido: $ALVO (use [a-z][a-z0-9_]*)"
  [ "$ALVO" != "postgres" ] && [ "$ALVO" != "template0" ] && [ "$ALVO" != "template1" ] || die "banco reservado: $ALVO"
  if [ "$ALVO" = "cifrai" ] && [ "$FORCE" -ne 1 ]; then
    die "recuso sobrescrever o banco 'cifrai' do stack sem --force-overwrite (e confirmacao). Para testar, use --ephemeral ou outro --target-db."
  fi
else
  ALVO="cifrai_restore"
  [ "$FORCE" -eq 0 ] || die "--force-overwrite so faz sentido com --target-db"
fi

# Dump -> stdout em claro (descriptografa .age sem gravar o claro em disco).
ler_dump() {
  case "$DUMP" in
    *.age)
      command -v age >/dev/null 2>&1 || die "dump .age mas o comando 'age' nao existe"
      [ -n "${BACKUP_AGE_IDENTITY:-}" ] && [ -f "$BACKUP_AGE_IDENTITY" ] || die "defina BACKUP_AGE_IDENTITY com o arquivo de identidade age"
      age -d -i "$BACKUP_AGE_IDENTITY" "$DUMP" ;;
    *) cat "$DUMP" ;;
  esac
}

# Integridade: confere o .sha256 ao lado, se existir.
if [ -f "$DUMP.sha256" ]; then
  (cd "$(dirname "$DUMP")" && sha256sum -c --status "$(basename "$DUMP").sha256") || die "SHA-256 nao confere com $DUMP.sha256 (arquivo corrompido ou adulterado)"
  echo "==> SHA-256 confere"
else
  echo "AVISO: $DUMP.sha256 ausente; integridade nao verificada." >&2
fi

CONTAINER=""
if [ "$MODO" = "ephemeral" ]; then
  IMAGEM="${PG_IMAGE:-}"
  if [ -z "$IMAGEM" ]; then
    IMAGEM="$(grep -m1 -oE 'image: *postgres:[^ ]+' compose.yaml | sed 's/image: *//')"
  fi
  [ -n "$IMAGEM" ] || die "nao consegui descobrir a imagem do postgres (defina PG_IMAGE)"
  CONTAINER="cifrai-restore-$(openssl rand -hex 4)"
  echo "==> subindo Postgres efemero $CONTAINER ($IMAGEM), sem porta publicada e sem rede de servico"
  docker run -d --name "$CONTAINER" --label cifrai.restore=1 --network none \
    -e POSTGRES_USER=cifrai_admin -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" \
    -e PG_MIG_PASSWORD="$(openssl rand -hex 16)" -e PG_APP_PASSWORD="$(openssl rand -hex 16)" \
    -e POSTGRES_INITDB_ARGS='--locale-provider=builtin --builtin-locale=C.UTF-8 --encoding=UTF8' \
    -v "$RAIZ/infra/postgres/init:/docker-entrypoint-initdb.d:ro" "$IMAGEM" >/dev/null
  limpar() {
    if [ "$KEEP" -eq 1 ]; then echo "    container mantido: $CONTAINER (remova com: docker rm -fv $CONTAINER)"
    else docker rm -fv "$CONTAINER" >/dev/null 2>&1 || true; fi
  }
  trap limpar EXIT
  PGX=(docker exec -i "$CONTAINER")
  for _ in $(seq 1 60); do
    "${PGX[@]}" pg_isready -q -h 127.0.0.1 -U cifrai_admin -d postgres 2>/dev/null && break
    sleep 1
  done
  "${PGX[@]}" pg_isready -q -h 127.0.0.1 -U cifrai_admin -d postgres || die "Postgres efemero nao ficou pronto"
else
  read -r -a COMPOSE <<<"${CIFRAI_COMPOSE:-docker compose -f compose.yaml}"
  PGX=("${COMPOSE[@]}" exec -T postgres)
  "${PGX[@]}" pg_isready -q -U cifrai_admin -d postgres || die "servico postgres do compose nao esta pronto"
fi
ADM=("${PGX[@]}" psql -X -q -v ON_ERROR_STOP=1 -U cifrai_admin -d postgres)

EXISTE="$("${ADM[@]}" -Atc "SELECT 1 FROM pg_database WHERE datname = '$ALVO'")"
if [ -n "$EXISTE" ]; then
  [ "$FORCE" -eq 1 ] || die "o banco '$ALVO' ja existe; escolha outro nome (ou --force-overwrite)"
  echo "ATENCAO: --force-overwrite vai APAGAR o banco '$ALVO' e restaurar o dump no lugar." >&2
  echo "         Pare a API antes (docker compose stop api) e confirme que tem backup do estado atual." >&2
  if [ -z "$CONFIRM" ]; then
    [ -t 0 ] || die "sem terminal para confirmar; passe --confirm $ALVO"
    read -r -p "Digite o nome do banco ($ALVO) para confirmar: " CONFIRM
  fi
  [ "$CONFIRM" = "$ALVO" ] || die "confirmacao nao confere; nada foi alterado"
  "${ADM[@]}" -c "DROP DATABASE \"$ALVO\" WITH (FORCE)"
fi
echo "==> criando banco $ALVO (dono cifrai_mig)"
"${ADM[@]}" -c "CREATE DATABASE \"$ALVO\" OWNER cifrai_mig"

echo "==> pg_restore como cifrai_mig (--single-transaction --exit-on-error)"
if ! ler_dump | "${PGX[@]}" pg_restore -U cifrai_mig -d "$ALVO" --single-transaction --exit-on-error; then
  "${ADM[@]}" -c "DROP DATABASE IF EXISTS \"$ALVO\" WITH (FORCE)" || true
  die "restore falhou (decifragem ou pg_restore); o banco parcial '$ALVO' foi removido"
fi

echo "==> reaplicando o que o dump nao carrega (CONNECT, PUBLIC, search_path)"
"${ADM[@]}" -v db="$ALVO" <<'SQL'
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO cifrai_app;
ALTER ROLE cifrai_mig IN DATABASE :"db" SET search_path = cifrai;
SQL

ADMDB=("${PGX[@]}" psql -X -q -v ON_ERROR_STOP=1 -U cifrai_admin -d "$ALVO")
# pg_proc nao vai no dump: o banco recriado volta com os EXECUTE de large objects abertos a PUBLIC.
"${ADMDB[@]}" <"$RAIZ/infra/postgres/init/lib/lo-hardening.sql"
SEM_ACESSO="$("${ADMDB[@]}" -Atc "SELECT count(*) FROM pg_tables WHERE schemaname = 'cifrai' AND tablename <> 'flyway_schema_history' AND NOT has_table_privilege('cifrai_app', format('%I.%I', schemaname, tablename), 'SELECT')")"
[ "$SEM_ACESSO" = "0" ] || die "$SEM_ACESSO tabela(s) sem SELECT para cifrai_app apos o restore (ACLs incoerentes)"
echo "==> contagem de linhas por tabela (schema cifrai) em $ALVO:"
"${ADMDB[@]}" -Atc "SELECT table_name || ' ' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text FROM information_schema.tables WHERE table_schema = 'cifrai' AND table_type = 'BASE TABLE' ORDER BY 1" | sed 's/^/    /'
echo "==> restore concluido em '$ALVO'. Proximo passo: flyway validate e db/tests/app-privileges.mjs (docs/runbooks/backup-restore.md)."
