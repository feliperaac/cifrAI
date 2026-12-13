-- Concessoes do papel cifrai_backoffice_ops (F1-26.9 / A2, V021): so CLI, na VM. CONNECT, uso do schema e EXECUTE SO nas 6
-- funcoes de operacao. Nenhuma tabela, view ou default privilege. Idempotente. Executar como cifrai_admin no banco cifrai.
-- Usado por infra/scripts/add-backoffice-ops-role.sh e pelo 01-roles.sh. Funcoes ausentes (antes da V021) sao ignoradas;
-- rode de novo depois de migrar (a V021 tambem concede, se o papel ja existir).
GRANT CONNECT ON DATABASE cifrai TO cifrai_backoffice_ops;
GRANT USAGE ON SCHEMA cifrai TO cifrai_backoffice_ops;
DO $$
DECLARE
    v record;
BEGIN
    FOR v IN
        SELECT p.oid::pg_catalog.regprocedure AS sig
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'cifrai'
           AND p.proname IN ('bo_account_create', 'bo_account_activate', 'bo_admin_reset_totp',
                             'bo_deletion_ledger_match', 'bo_reapply_deletion', 'bo_audit_verify')
    LOOP
        EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO cifrai_backoffice_ops', v.sig);
    END LOOP;
END
$$;
