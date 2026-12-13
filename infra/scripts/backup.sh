#!/usr/bin/env bash
# Backup logico do banco `cifrai` (ADR-0005): pg_dump -Fc dentro do servico postgres do compose.
# Uso: infra/scripts/backup.sh [--help]
#
# Papel usado: cifrai_mig. E dono de tudo no schema cifrai (le todas as tabelas, inclusive flyway_schema_history), nao e
# superusuario e nao e usado pela API. cifrai_app nao serve (nao ve flyway_schema_history); cifrai_admin teria mais poder que o necessario.
# A conexao e por socket Unix dentro do container (pg_hba da imagem oficial: local = trust), entao nenhuma senha
# e lida, passada em argv ou impressa, e a rotacao de senha (docs/runbooks/troca-senha-papeis.md) nao quebra o backup.
#
# Variaveis (todas opcionais):
#   CIFRAI_COMPOSE              comando compose (padrao: "docker compose -f compose.yaml"); usado nos testes com projeto isolado
#   BACKUP_DIR                  destino (padrao ./backups, modo 700; arquivos 600; ignorado pelo git)
#   BACKUP_AGE_RECIPIENT        chave publica age (age1...) ou "-R arquivo"; criptografa o dump (recomendado; LGPD: ha e-mail e hash de senha)
#   BACKUP_REQUIRE_ENCRYPTION   padrao 1: falha se nao houver BACKUP_AGE_RECIPIENT (o dump tem e-mail e hash de senha).
#                               0 = excecao EXPLICITA: avisa e grava em claro (so testes/descarte)
#   BACKUP_KEEP_DAYS            retencao em dias (padrao 14; 0 desliga a limpeza)
#   (ancora) grava <dump>.audit-anchor com chain_seq e row_hash do ultimo elo de admin_audit_log (ADR-0007), lido ANTES do
#                               dump; nao e segredo (hash de uma linha de auditoria). Copie-a para FORA da VM (BACKUP_ANCHOR_FILE no
#                               BACKUP_UPLOAD_CMD) e, de preferencia, para um local que o atacante do banco nao reescreva. Ver docs/runbooks/admin-deploy.md.
#   BACKUP_REQUIRE_OFFSITE      1 = falha se nao houver BACKUP_UPLOAD_CMD ou se ele nao enviar a ancora (BACKUP_ANCHOR_FILE) quando ela existe.
#                               Padrao: 1 SEMPRE (nao depende de INIT_ENV, que o cron nao exporta). 0 explicito = excecao (so aviso):
#                               use so em dev/testes (test-backup-restore.sh, test-deploy.sh). F1-26.9 B6/N4.
#   BACKUP_UPLOAD_CMD           comando shell executado ao final com BACKUP_FILE e BACKUP_SHA256_FILE no ambiente
#                               (copia para FORA da VM, ex.: rclone/scp/s3). Sem isto o backup mora no mesmo disco do banco.
# AVISO: este script NAO substitui a copia fora da VM. Perdeu a VM/disco, perdeu o banco e o backup junto.
set -euo pipefail
umask 077

case "${1:-}" in
  -h | --help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  "") ;;
  *) echo "Argumento desconhecido: $1 (use --help)" >&2; exit 2 ;;
esac

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"

read -r -a COMPOSE <<<"${CIFRAI_COMPOSE:-docker compose -f compose.yaml}"
BACKUP_DIR="${BACKUP_DIR:-$RAIZ/backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
REQUIRE_ENC="${BACKUP_REQUIRE_ENCRYPTION:-1}"

die() { echo "ERRO: $*" >&2; exit 1; }
[[ "$KEEP_DAYS" =~ ^[0-9]+$ ]] || die "BACKUP_KEEP_DAYS deve ser inteiro (>= 0)"

# Criptografia: decide antes de gastar tempo com o dump.
CRIPTO=0
if [ -n "$RECIPIENT" ]; then
  command -v age >/dev/null 2>&1 || die "BACKUP_AGE_RECIPIENT definido mas o comando 'age' nao existe (instale: apt install age)"
  CRIPTO=1
elif [ "$REQUIRE_ENC" != "0" ]; then
  die "criptografia obrigatoria: defina BACKUP_AGE_RECIPIENT (chave publica age) ou, so como excecao explicita, BACKUP_REQUIRE_ENCRYPTION=0"
fi
if [ "$CRIPTO" -eq 0 ]; then
  echo "AVISO: backup SEM criptografia por BACKUP_REQUIRE_ENCRYPTION=0 (contem e-mail e hash de senha)." >&2
fi
# Padrao seguro: exige copia fora da VM em qualquer ambiente; so BACKUP_REQUIRE_OFFSITE=0 explicito a dispensa.
REQUIRE_OFFSITE="${BACKUP_REQUIRE_OFFSITE:-1}"
if [ -z "${BACKUP_UPLOAD_CMD:-}" ] && [ "$REQUIRE_OFFSITE" = "1" ]; then
  die "copia fora da VM obrigatoria (padrao): defina BACKUP_UPLOAD_CMD (dump + ancora) ou, so como excecao explicita, BACKUP_REQUIRE_OFFSITE=0"
fi
if [ -z "${BACKUP_UPLOAD_CMD:-}" ]; then
  echo "AVISO: BACKUP_UPLOAD_CMD nao definido: o backup fica so nesta VM (nao protege contra perda do disco)." >&2
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
BASE="cifrai-$TS.dump"
PARCIAL="$BACKUP_DIR/$BASE.partial"
FINAL_CLARO="$BACKUP_DIR/$BASE"
BACKUP_OK=0
# A ancora so fica se o backup terminar (senao apontaria para um dump que nao existe).
trap 'rm -f "$PARCIAL" "$FINAL_CLARO.age.partial"; [ "$BACKUP_OK" -eq 1 ] || rm -f "$FINAL_CLARO.audit-anchor"' EXIT

PGX=("${COMPOSE[@]}" exec -T postgres)
"${PGX[@]}" pg_isready -q -U cifrai_mig -d cifrai || die "servico postgres do compose nao esta pronto (suba o stack antes)"

# Ancora da cadeia de auditoria: lida antes do dump (o dump tem esse elo ou outros mais novos). Mesmo papel do dump
# (cifrai_mig, dono da tabela; so le). Tabela ausente (antes da V014) = sem ancora, sem erro.
ANCORA=""
TEM_AUDIT="$("${PGX[@]}" psql -X -qAt -U cifrai_mig -d cifrai -c "SELECT to_regclass('cifrai.admin_audit_log') IS NOT NULL" | tr -d '[:space:]')"
if [ "$TEM_AUDIT" = "t" ]; then
  LINHA="$("${PGX[@]}" psql -X -qAt -F ' ' -U cifrai_mig -d cifrai -c "SELECT chain_seq, encode(row_hash, 'hex') FROM cifrai.admin_audit_log ORDER BY chain_seq DESC LIMIT 1" | tr -d '\r')"
  if [ -n "$LINHA" ]; then
    ANCORA_SEQ="${LINHA%% *}"
    ANCORA_HASH="${LINHA##* }"
    [[ "$ANCORA_SEQ" =~ ^[0-9]+$ && "$ANCORA_HASH" =~ ^[0-9a-f]{64}$ ]] || die "ancora de auditoria em formato inesperado"
    ANCORA="$BACKUP_DIR/$BASE.audit-anchor"
    printf 'chain_seq=%s\nrow_hash=%s\ncreated_utc=%s\n' "$ANCORA_SEQ" "$ANCORA_HASH" "$TS" >"$ANCORA"
    echo "==> ancora da auditoria: chain_seq=$ANCORA_SEQ"
  else
    echo "    auditoria vazia: sem ancora"
  fi
fi

echo "==> pg_dump -Fc --no-large-objects (banco cifrai, papel cifrai_mig; a app nao usa large objects)"
"${PGX[@]}" pg_dump -Fc --no-large-objects --exclude-schema=pg_catalog -U cifrai_mig -d cifrai >"$PARCIAL"
[ -s "$PARCIAL" ] || die "dump vazio"

echo "==> verificando com pg_restore --list"
ITENS="$("${PGX[@]}" pg_restore --list <"$PARCIAL" | grep -c 'TABLE DATA' || true)"
[ "$ITENS" -ge 1 ] || die "pg_restore --list nao encontrou nenhuma tabela com dados no dump"
echo "    entradas TABLE DATA: $ITENS"

if [ "$CRIPTO" -eq 1 ]; then
  echo "==> criptografando com age"
  FINAL="$FINAL_CLARO.age"
  # shellcheck disable=SC2086
  if [ "${RECIPIENT#-R }" != "$RECIPIENT" ]; then
    age -R "${RECIPIENT#-R }" -o "$FINAL.partial" "$PARCIAL"
  else
    age -r "$RECIPIENT" -o "$FINAL.partial" "$PARCIAL"
  fi
  [ -s "$FINAL.partial" ] || die "age gerou arquivo vazio"
  mv "$FINAL.partial" "$FINAL"
  rm -f "$PARCIAL"
else
  FINAL="$FINAL_CLARO"
  mv "$PARCIAL" "$FINAL"
fi
chmod 600 "$FINAL"

SHAFILE="$FINAL.sha256"
(cd "$BACKUP_DIR" && sha256sum "$(basename "$FINAL")" >"$(basename "$SHAFILE")")
chmod 600 "$SHAFILE"
BACKUP_OK=1
echo "==> backup: $FINAL ($(wc -c <"$FINAL") bytes)"
echo "    sha256: $(cut -d' ' -f1 "$SHAFILE")"

if [ "$KEEP_DAYS" -gt 0 ]; then
  # Limpa so apos sucesso, e so nomes que este script gera.
  find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'cifrai-*.dump' -o -name 'cifrai-*.dump.age' -o -name 'cifrai-*.dump.sha256' -o -name 'cifrai-*.dump.age.sha256' -o -name 'cifrai-*.dump.audit-anchor' \) \
    -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/    removido (retencao): /'
fi

if [ -n "${BACKUP_UPLOAD_CMD:-}" ]; then
  if [ -n "$ANCORA" ] && [[ "$BACKUP_UPLOAD_CMD" != *BACKUP_ANCHOR_FILE* ]]; then
    MSG="BACKUP_UPLOAD_CMD nao referencia BACKUP_ANCHOR_FILE: a ancora da auditoria ficaria so nesta VM (B6)"
    [ "$REQUIRE_OFFSITE" = "1" ] && die "$MSG (backup local mantido em $FINAL)"
    echo "AVISO: $MSG" >&2
  fi
  echo "==> enviando para fora da VM (BACKUP_UPLOAD_CMD)"
  BACKUP_FILE="$FINAL" BACKUP_SHA256_FILE="$SHAFILE" BACKUP_ANCHOR_FILE="$ANCORA" bash -c "$BACKUP_UPLOAD_CMD" || die "BACKUP_UPLOAD_CMD falhou (o backup local foi mantido em $FINAL)"
fi
echo "$FINAL"
