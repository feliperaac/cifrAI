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
#   BACKUP_UPLOAD_CMD           comando shell executado ao final com BACKUP_FILE e BACKUP_SHA256_FILE no ambiente
#                               (copia para FORA da VM, ex.: rclone/scp/s3). Sem isto o backup mora no mesmo disco do banco.
# AVISO: este script NAO substitui a copia fora da VM. Perdeu a VM/disco, perdeu o banco e o backup junto.
set -euo pipefail
umask 077

case "${1:-}" in
  -h | --help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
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
if [ -z "${BACKUP_UPLOAD_CMD:-}" ]; then
  echo "AVISO: BACKUP_UPLOAD_CMD nao definido: o backup fica so nesta VM (nao protege contra perda do disco)." >&2
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
BASE="cifrai-$TS.dump"
PARCIAL="$BACKUP_DIR/$BASE.partial"
FINAL_CLARO="$BACKUP_DIR/$BASE"
trap 'rm -f "$PARCIAL" "$FINAL_CLARO.age.partial"' EXIT

PGX=("${COMPOSE[@]}" exec -T postgres)
"${PGX[@]}" pg_isready -q -U cifrai_mig -d cifrai || die "servico postgres do compose nao esta pronto (suba o stack antes)"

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
echo "==> backup: $FINAL ($(wc -c <"$FINAL") bytes)"
echo "    sha256: $(cut -d' ' -f1 "$SHAFILE")"

if [ "$KEEP_DAYS" -gt 0 ]; then
  # Limpa so apos sucesso, e so nomes que este script gera.
  find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'cifrai-*.dump' -o -name 'cifrai-*.dump.age' -o -name 'cifrai-*.dump.sha256' -o -name 'cifrai-*.dump.age.sha256' \) \
    -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/    removido (retencao): /'
fi

if [ -n "${BACKUP_UPLOAD_CMD:-}" ]; then
  echo "==> enviando para fora da VM (BACKUP_UPLOAD_CMD)"
  BACKUP_FILE="$FINAL" BACKUP_SHA256_FILE="$SHAFILE" bash -c "$BACKUP_UPLOAD_CMD" || die "BACKUP_UPLOAD_CMD falhou (o backup local foi mantido em $FINAL)"
fi
echo "$FINAL"
