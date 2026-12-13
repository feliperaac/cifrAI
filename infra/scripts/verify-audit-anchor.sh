#!/usr/bin/env bash
# Confere a ancora de auditoria (<dump>.audit-anchor, gravada pelo backup.sh) contra o banco RESTAURADO (ADR-0007).
# Uso: infra/scripts/verify-audit-anchor.sh <arquivo.audit-anchor>
# Passa se a linha de admin_audit_log com o chain_seq da ancora existe e tem o mesmo row_hash. Combine com o `verify-audit`
# da CLI (cadeia integra de ponta a ponta): a ancora prova que nada anterior ao backup foi trocado/removido; o verify-audit,
# que a cadeia restaurada e coerente. Papel: cifrai_mig por socket Unix no container postgres (so leitura; sem senha).
# Variavel: CIFRAI_COMPOSE (padrao "docker compose -f compose.yaml"). Exit 0 ok, 1 divergente, 2 uso.
set -euo pipefail
case "${1:-}" in
  -h | --help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  "") echo "Uso: $0 <arquivo.audit-anchor>" >&2; exit 2 ;;
esac
ARQ="$1"
[ -f "$ARQ" ] || { echo "ERRO: ancora inexistente: $ARQ" >&2; exit 2; }
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"
read -r -a COMPOSE <<<"${CIFRAI_COMPOSE:-docker compose -f compose.yaml}"

SEQ="$(sed -n 's/^chain_seq=\([0-9]\{1,\}\)$/\1/p' "$ARQ")"
HASH="$(sed -n 's/^row_hash=\([0-9a-f]\{64\}\)$/\1/p' "$ARQ")"
[ -n "$SEQ" ] && [ -n "$HASH" ] || { echo "ERRO: ancora em formato invalido" >&2; exit 2; }

# SEQ e HASH ja validados por regex acima (so digitos / hex): seguros no SQL.
ATUAL="$("${COMPOSE[@]}" exec -T postgres psql -X -qAt -U cifrai_mig -d cifrai \
  -c "SELECT encode(row_hash, 'hex') FROM cifrai.admin_audit_log WHERE chain_seq = $SEQ" | tr -d '[:space:]')"
if [ "$ATUAL" = "$HASH" ]; then
  echo "ancora OK: chain_seq=$SEQ confere com o banco restaurado"
else
  echo "ANCORA DIVERGENTE: chain_seq=$SEQ ausente ou com hash diferente (auditoria adulterada, truncada ou backup errado)" >&2
  exit 1
fi
