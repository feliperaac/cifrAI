#!/bin/sh
# Executado pelo entrypoint do postgres SOMENTE em volume vazio (initdb).
# Senhas vem do ambiente; nada hardcoded. Mudar senha depois: ALTER ROLE (ver runbook).
set -eu

: "${PG_MIG_PASSWORD:?defina PG_MIG_PASSWORD}"
: "${PG_APP_PASSWORD:?defina PG_APP_PASSWORD}"

# As senhas passam como variaveis do psql (:'var' escapa como literal), nunca por interpolacao de shell no SQL.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v mig_pw="$PG_MIG_PASSWORD" -v app_pw="$PG_APP_PASSWORD" <<'SQL'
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
