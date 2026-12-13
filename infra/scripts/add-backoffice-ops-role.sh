#!/usr/bin/env bash
# Cria (ou atualiza) o papel cifrai_backoffice_ops (A2/V021): operacoes de CLI na VM (criar/ativar admin, reset-totp,
# reapply-deletions, verify-audit). Idempotente. A senha vem do AMBIENTE (PG_BACKOFFICE_OPS_PASSWORD), nunca de argv, e NUNCA
# vai ao .env do servico api: so ao shell da VM. Pode rodar antes OU depois da V021 (rode de novo depois, se foi antes).
# Uso: PG_BACKOFFICE_OPS_PASSWORD=... infra/scripts/add-backoffice-ops-role.sh   (CIFRAI_COMPOSE sobrescreve o comando compose)
# Runbooks: docs/runbooks/papel-backoffice.md, docs/runbooks/admin-deploy.md
set -euo pipefail
: "${PG_BACKOFFICE_OPS_PASSWORD:?defina PG_BACKOFFICE_OPS_PASSWORD no ambiente (openssl rand -base64 24)}"
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"
read -r -a COMPOSE <<<"${CIFRAI_COMPOSE:-docker compose -f compose.yaml}"
if [ "${INIT_ENV:-}" = "production" ]; then
  case "$PG_BACKOFFICE_OPS_PASSWORD" in
    "" | [Cc][Hh][Aa][Nn][Gg][Ee]_[Mm][Ee]* | dev_*) echo "ERRO: senha placeholder em producao." >&2; exit 1 ;;
  esac
fi
export PG_BACKOFFICE_OPS_PASSWORD
# -e NOME (sem =valor): o valor vem do ambiente do shell, nao do argv do docker.
"${COMPOSE[@]}" exec -T -e PG_BACKOFFICE_OPS_PASSWORD postgres psql -X -q -v ON_ERROR_STOP=1 -U cifrai_admin -d postgres <<'SQL'
\getenv ops_pw PG_BACKOFFICE_OPS_PASSWORD
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cifrai_backoffice_ops') AS novo \gset
\if :novo
CREATE ROLE cifrai_backoffice_ops LOGIN PASSWORD :'ops_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\else
ALTER ROLE cifrai_backoffice_ops LOGIN PASSWORD :'ops_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\endif
ALTER ROLE cifrai_backoffice_ops SET search_path = cifrai;
ALTER ROLE cifrai_backoffice_ops SET timezone = 'UTC';
ALTER ROLE cifrai_backoffice_ops SET statement_timeout = '30s';
ALTER ROLE cifrai_backoffice_ops SET lock_timeout = '5s';
ALTER ROLE cifrai_backoffice_ops SET idle_in_transaction_session_timeout = '30s';
-- N8: a chave HMAC trafega como parametro; nenhum log de statement/parametro para este papel (superuser pode sobrepor, ver runbook).
ALTER ROLE cifrai_backoffice_ops SET log_statement = 'none';
ALTER ROLE cifrai_backoffice_ops SET log_parameter_max_length = 0;
ALTER ROLE cifrai_backoffice_ops SET log_min_duration_statement = -1;
SQL
"${COMPOSE[@]}" exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U cifrai_admin -d cifrai <infra/postgres/init/lib/backoffice-ops-grants.sql
echo "ok: cifrai_backoffice_ops configurado"
