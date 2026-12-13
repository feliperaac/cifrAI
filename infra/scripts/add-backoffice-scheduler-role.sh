#!/usr/bin/env bash
# Cria (ou atualiza) o papel cifrai_scheduler (F1-26.9 N1/V022): agendador in-process da API (exclusoes vencidas e purga de
# retencao); so EXECUTE em bo_list_due_deletions, bo_execute_deletion e bo_purge_expired_logs. Idempotente. A senha vem do AMBIENTE
# (PG_SCHEDULER_PASSWORD), nunca de argv; vai ao .env do servico api (e so a ele). Pode rodar antes OU depois da V022 (rode de novo
# depois, se foi antes: reaplica os GRANTs por nome).
# Uso: PG_SCHEDULER_PASSWORD=... infra/scripts/add-backoffice-scheduler-role.sh   (CIFRAI_COMPOSE sobrescreve o comando compose)
# Runbooks: docs/runbooks/papel-backoffice.md, docs/runbooks/admin-deploy.md
set -euo pipefail
: "${PG_SCHEDULER_PASSWORD:?defina PG_SCHEDULER_PASSWORD no ambiente (openssl rand -base64 24)}"
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"
read -r -a COMPOSE <<<"${CIFRAI_COMPOSE:-docker compose -f compose.yaml}"
if [ "${INIT_ENV:-}" = "production" ]; then
  case "$PG_SCHEDULER_PASSWORD" in
    "" | [Cc][Hh][Aa][Nn][Gg][Ee]_[Mm][Ee]* | dev_*) echo "ERRO: senha placeholder em producao." >&2; exit 1 ;;
  esac
fi
export PG_SCHEDULER_PASSWORD
# -e NOME (sem =valor): o valor vem do ambiente do shell, nao do argv do docker.
"${COMPOSE[@]}" exec -T -e PG_SCHEDULER_PASSWORD postgres psql -X -q -v ON_ERROR_STOP=1 -U cifrai_admin -d postgres <<'SQL'
\getenv sched_pw PG_SCHEDULER_PASSWORD
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cifrai_scheduler') AS novo \gset
\if :novo
CREATE ROLE cifrai_scheduler LOGIN PASSWORD :'sched_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\else
ALTER ROLE cifrai_scheduler LOGIN PASSWORD :'sched_pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\endif
ALTER ROLE cifrai_scheduler SET search_path = cifrai;
ALTER ROLE cifrai_scheduler SET timezone = 'UTC';
ALTER ROLE cifrai_scheduler SET statement_timeout = '30s';
ALTER ROLE cifrai_scheduler SET lock_timeout = '5s';
ALTER ROLE cifrai_scheduler SET idle_in_transaction_session_timeout = '30s';
-- N8: a chave HMAC trafega como parametro; nenhum log de statement/parametro para este papel (superuser pode sobrepor, ver runbook).
ALTER ROLE cifrai_scheduler SET log_statement = 'none';
ALTER ROLE cifrai_scheduler SET log_parameter_max_length = 0;
ALTER ROLE cifrai_scheduler SET log_min_duration_statement = -1;
SQL
"${COMPOSE[@]}" exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U cifrai_admin -d cifrai <infra/postgres/init/lib/scheduler-grants.sql
echo "ok: cifrai_scheduler configurado"
