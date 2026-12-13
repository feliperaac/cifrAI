#!/bin/sh
# Executado pelo entrypoint do postgres SOMENTE em volume vazio (initdb).
# Senhas vem do ambiente; nada hardcoded. Mudar senha depois: ALTER ROLE (ver runbook).
# INIT_ENV=production: recusa senhas placeholder (CHANGE_ME*, dev_*) e vazias, para nao criar um banco de prod com senha publica.
set -eu

: "${PG_MIG_PASSWORD:?defina PG_MIG_PASSWORD}"
: "${PG_APP_PASSWORD:?defina PG_APP_PASSWORD}"

if [ "${INIT_ENV:-}" = "production" ]; then
  for nome in POSTGRES_PASSWORD PG_MIG_PASSWORD PG_APP_PASSWORD; do
    valor="$(printenv "$nome" || true)"
    case "$valor" in
      "" | [Cc][Hh][Aa][Nn][Gg][Ee]_[Mm][Ee]* | dev_*)
        echo "ERRO: INIT_ENV=production e $nome esta vazia ou e um placeholder (CHANGE_ME*/dev_*). Defina uma senha forte (openssl rand -base64 24)." >&2
        exit 1
        ;;
    esac
  done
fi

# cifrai_backoffice (ADR-0007) e opcional: sem PG_BACKOFFICE_PASSWORD o init o pula e avisa; crie depois com
# infra/scripts/add-backoffice-role.sh. Em production, uma senha placeholder e recusada.
BACKOFFICE_PW="${PG_BACKOFFICE_PASSWORD:-}"
if [ "${INIT_ENV:-}" = "production" ]; then
  case "$BACKOFFICE_PW" in
    [Cc][Hh][Aa][Nn][Gg][Ee]_[Mm][Ee]* | dev_*)
      echo "ERRO: INIT_ENV=production e PG_BACKOFFICE_PASSWORD e um placeholder (CHANGE_ME*/dev_*)." >&2
      exit 1
      ;;
  esac
fi

# As senhas NAO vao em argv (visivel em /proc/<pid>/cmdline e `ps`): o psql as le do ambiente com \getenv (PG15+)
# e :'var' as escapa como literal SQL. Nada de interpolacao de shell no SQL.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv mig_pw PG_MIG_PASSWORD
\getenv app_pw PG_APP_PASSWORD
CREATE ROLE cifrai_mig LOGIN PASSWORD :'mig_pw'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE ROLE cifrai_app LOGIN PASSWORD :'app_pw'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;

CREATE DATABASE cifrai OWNER cifrai_mig;
REVOKE ALL ON DATABASE cifrai FROM PUBLIC;
GRANT CONNECT ON DATABASE cifrai TO cifrai_app;
-- CONNECT e concedido a PUBLIC por padrao nos outros bancos; sem isto o app entraria em postgres/template1.
REVOKE CONNECT ON DATABASE postgres FROM PUBLIC;
REVOKE CONNECT ON DATABASE template1 FROM PUBLIC;

-- Defaults por papel. Valores conservadores; ajustar com medicao.
ALTER ROLE cifrai_mig IN DATABASE cifrai SET search_path = cifrai;
ALTER ROLE cifrai_app SET search_path = cifrai;
ALTER ROLE cifrai_app SET timezone = 'UTC';
ALTER ROLE cifrai_app SET statement_timeout = '15s';
ALTER ROLE cifrai_app SET lock_timeout = '5s';
ALTER ROLE cifrai_app SET idle_in_transaction_session_timeout = '30s';
SQL

# Large objects (ver lib/lo-hardening.sql): template1 (bancos futuros/restaurados herdam) e cifrai.
for db in template1 cifrai; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$db" -f /docker-entrypoint-initdb.d/lib/lo-hardening.sql
done

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname cifrai <<'SQL'
-- Ninguem cria objetos no schema public.
REVOKE ALL ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA cifrai AUTHORIZATION cifrai_mig;
GRANT USAGE ON SCHEMA cifrai TO cifrai_app;

-- Tudo que o Flyway (cifrai_mig) criar no schema cifrai fica acessivel ao app com DML minimo.
ALTER DEFAULT PRIVILEGES FOR ROLE cifrai_mig IN SCHEMA cifrai
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cifrai_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cifrai_mig IN SCHEMA cifrai
  GRANT USAGE, SELECT ON SEQUENCES TO cifrai_app;
SQL

if [ -n "$BACKOFFICE_PW" ]; then
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv bo_pw PG_BACKOFFICE_PASSWORD
CREATE ROLE cifrai_backoffice LOGIN PASSWORD :'bo_pw'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER ROLE cifrai_backoffice SET search_path = cifrai;
ALTER ROLE cifrai_backoffice SET timezone = 'UTC';
ALTER ROLE cifrai_backoffice SET statement_timeout = '30s';
ALTER ROLE cifrai_backoffice SET lock_timeout = '5s';
ALTER ROLE cifrai_backoffice SET idle_in_transaction_session_timeout = '30s';
SQL
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname cifrai -f /docker-entrypoint-initdb.d/lib/backoffice-grants.sql
else
  echo "AVISO: PG_BACKOFFICE_PASSWORD vazio; cifrai_backoffice nao criado (use infra/scripts/add-backoffice-role.sh)." >&2
fi

# cifrai_backoffice_ops (A2/V021, so CLI): a senha normalmente NAO esta no ambiente do postgres (vive so no shell da VM; use
# infra/scripts/add-backoffice-ops-role.sh). Este bloco serve a ambientes efemeros (validate --db) que a injetam no init.
OPS_PW="${PG_BACKOFFICE_OPS_PASSWORD:-}"
if [ -n "$OPS_PW" ]; then
  if [ "${INIT_ENV:-}" = "production" ]; then
    case "$OPS_PW" in
      [Cc][Hh][Aa][Nn][Gg][Ee]_[Mm][Ee]* | dev_*)
        echo "ERRO: INIT_ENV=production e PG_BACKOFFICE_OPS_PASSWORD e um placeholder (CHANGE_ME*/dev_*)." >&2
        exit 1
        ;;
    esac
  fi
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv ops_pw PG_BACKOFFICE_OPS_PASSWORD
CREATE ROLE cifrai_backoffice_ops LOGIN PASSWORD :'ops_pw'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER ROLE cifrai_backoffice_ops SET search_path = cifrai;
ALTER ROLE cifrai_backoffice_ops SET timezone = 'UTC';
ALTER ROLE cifrai_backoffice_ops SET statement_timeout = '30s';
ALTER ROLE cifrai_backoffice_ops SET lock_timeout = '5s';
ALTER ROLE cifrai_backoffice_ops SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE cifrai_backoffice_ops SET log_statement = 'none';
ALTER ROLE cifrai_backoffice_ops SET log_parameter_max_length = 0;
ALTER ROLE cifrai_backoffice_ops SET log_min_duration_statement = -1;
SQL
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname cifrai -f /docker-entrypoint-initdb.d/lib/backoffice-ops-grants.sql
fi

# cifrai_scheduler (F1-26.9 N1/V022, agendador in-process): papel proprio, so EXECUTE em 3 funcoes bo_*. Em prod a senha normalmente
# NAO esta no ambiente do postgres (use infra/scripts/add-backoffice-scheduler-role.sh); este bloco serve a ambientes efemeros.
SCHED_PW="${PG_SCHEDULER_PASSWORD:-}"
if [ -n "$SCHED_PW" ]; then
  if [ "${INIT_ENV:-}" = "production" ]; then
    case "$SCHED_PW" in
      [Cc][Hh][Aa][Nn][Gg][Ee]_[Mm][Ee]* | dev_*)
        echo "ERRO: INIT_ENV=production e PG_SCHEDULER_PASSWORD e um placeholder (CHANGE_ME*/dev_*)." >&2
        exit 1
        ;;
    esac
  fi
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv sched_pw PG_SCHEDULER_PASSWORD
CREATE ROLE cifrai_scheduler LOGIN PASSWORD :'sched_pw'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
ALTER ROLE cifrai_scheduler SET search_path = cifrai;
ALTER ROLE cifrai_scheduler SET timezone = 'UTC';
ALTER ROLE cifrai_scheduler SET statement_timeout = '30s';
ALTER ROLE cifrai_scheduler SET lock_timeout = '5s';
ALTER ROLE cifrai_scheduler SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE cifrai_scheduler SET log_statement = 'none';
ALTER ROLE cifrai_scheduler SET log_parameter_max_length = 0;
ALTER ROLE cifrai_scheduler SET log_min_duration_statement = -1;
SQL
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname cifrai -f /docker-entrypoint-initdb.d/lib/scheduler-grants.sql
fi
