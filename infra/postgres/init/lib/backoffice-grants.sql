-- Concessoes do papel cifrai_backoffice (ADR-0007): CONNECT, uso do schema, SELECT SO nas views admin_v_* e EXECUTE so nas
-- funcoes bo_* (V016), MENOS as 6 so-CLI da V021 (cifrai_backoffice_ops) e as 3 do agendador da V022 (cifrai_scheduler, N1): aqui sao revogadas de novo. Nenhuma tabela base, nenhum default privilege. Idempotente. Executar como cifrai_admin no banco cifrai.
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
           -- A2 (V021): as 6 funcoes so-CLI sao do cifrai_backoffice_ops (lib/backoffice-ops-grants.sql), nunca deste papel.
           AND p.proname NOT IN ('bo_account_create', 'bo_account_activate', 'bo_admin_reset_totp',
                                 'bo_deletion_ledger_match', 'bo_reapply_deletion', 'bo_audit_verify',
                                 -- N1 (V022): agendador tem papel proprio (lib/scheduler-grants.sql).
                                 'bo_list_due_deletions', 'bo_execute_deletion', 'bo_purge_expired_logs')
    LOOP
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO cifrai_backoffice', v.sig);
    END LOOP;
    FOR v IN
        SELECT p.oid::pg_catalog.regprocedure AS sig
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'cifrai'
           AND p.proname IN ('bo_account_create', 'bo_account_activate', 'bo_admin_reset_totp',
                             'bo_deletion_ledger_match', 'bo_reapply_deletion', 'bo_audit_verify',
                             'bo_list_due_deletions', 'bo_execute_deletion', 'bo_purge_expired_logs')
    LOOP
        EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM cifrai_backoffice', v.sig);
    END LOOP;
END
$$;
