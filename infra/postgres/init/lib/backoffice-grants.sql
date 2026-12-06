-- Concessoes do papel cifrai_backoffice (ADR-0007): CONNECT, uso do schema, SELECT SO nas views admin_v_* e EXECUTE so nas
-- funcoes bo_* (V016). Nenhuma tabela base, nenhum default privilege. Idempotente. Executar como cifrai_admin no banco cifrai.
-- Usado por infra/scripts/add-backoffice-role.sh e pelo 01-roles.sh (neste, as views ainda nao existem: a V015 concede).
GRANT CONNECT ON DATABASE cifrai TO cifrai_backoffice;
GRANT USAGE ON SCHEMA cifrai TO cifrai_backoffice;
DO $$
DECLARE
    v record;
BEGIN
    FOR v IN
        SELECT c.relname
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'cifrai' AND c.relkind = 'v' AND c.relname LIKE 'admin\_v\_%'
    LOOP
        EXECUTE pg_catalog.format('GRANT SELECT ON TABLE cifrai.%I TO cifrai_backoffice', v.relname);
    END LOOP;
    FOR v IN
        SELECT p.oid::pg_catalog.regprocedure AS sig
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'cifrai' AND p.proname LIKE 'bo\_%'
    LOOP
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO cifrai_backoffice', v.sig);
    END LOOP;
END
$$;
