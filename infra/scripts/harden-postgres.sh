#!/usr/bin/env bash
# Aplica o hardening de large objects (infra/postgres/init/lib/lo-hardening.sql) em um Postgres JA criado
# (o init so roda em volume vazio). Idempotente. Rode apos subir o stack em volumes anteriores a esta mudanca
# e no deploy. Papel: cifrai_admin (dono das funcoes), via socket no container (sem senha em argv).
# Uso: infra/scripts/harden-postgres.sh        (CIFRAI_COMPOSE sobrescreve o comando compose)
set -euo pipefail
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"
read -r -a COMPOSE <<<"${CIFRAI_COMPOSE:-docker compose -f compose.yaml}"
for db in cifrai template1; do
  echo "==> lo-hardening em $db"
  "${COMPOSE[@]}" exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U cifrai_admin -d "$db" <infra/postgres/init/lib/lo-hardening.sql
done
echo "ok"
