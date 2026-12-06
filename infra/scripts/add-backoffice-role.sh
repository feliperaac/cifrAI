#!/usr/bin/env bash
# Cria (ou atualiza) o papel cifrai_backoffice (ADR-0007) em um Postgres JA criado: o init so roda em volume vazio.
# Idempotente. A senha vem do AMBIENTE (PG_BACKOFFICE_PASSWORD), nunca de argv; o psql a le com \getenv.
# Rode DEPOIS das migracoes V012+ (as views admin_v_* precisam existir para o GRANT SELECT).
# Uso: PG_BACKOFFICE_PASSWORD=... infra/scripts/add-backoffice-role.sh   (CIFRAI_COMPOSE sobrescreve o comando compose)
# Runbook: docs/runbooks/papel-backoffice.md
set -euo pipefail
: "${PG_BACKOFFICE_PASSWORD:?defina PG_BACKOFFICE_PASSWORD no ambiente (openssl rand -base64 24)}"
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"
read -r -a COMPOSE <<<"${CIFRAI_COMPOSE:-docker compose -f compose.yaml}"
if [ "${INIT_ENV:-}" = "production" ]; then
  case "$PG_BACKOFFICE_PASSWORD" in
    [Cc][Hh][Aa][Nn][Gg][Ee]_[Mm][Ee]* | dev_*) echo "ERRO: senha placeholder em producao." >&2; exit 1 ;;
  esac
fi
export PG_BACKOFFICE_PASSWORD
# -e NOME (sem =valor): o valor vem do ambiente do shell, nao do argv do docker.
"${COMPOSE[@]}" exec -T -e PG_BACKOFFICE_PASSWORD postgres psql -X -q -v ON_ERROR_STOP=1 -U cifrai_admin -d postgres <<'SQL'
\getenv bo_pw PG_BACKOFFICE_PASSWORD
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cifrai_backoffice') AS novo \gset
\if :novo
CREATE ROLE cifrai_backoffice LOGIN PASSWORD :'bo_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\else
ALTER ROLE cifrai_backoffice LOGIN PASSWORD :'bo_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\endif
ALTER ROLE cifrai_backoffice SET search_path = cifrai;
ALTER ROLE cifrai_backoffice SET timezone = 'UTC';
ALTER ROLE cifrai_backoffice SET statement_timeout = '30s';
ALTER ROLE cifrai_backoffice SET lock_timeout = '5s';
ALTER ROLE cifrai_backoffice SET idle_in_transaction_session_timeout = '30s';
SQL
"${COMPOSE[@]}" exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U cifrai_admin -d cifrai <infra/postgres/init/lib/backoffice-grants.sql
echo "ok: cifrai_backoffice configurado"
