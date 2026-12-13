-- Concessoes do papel cifrai_scheduler (F1-26.9 N1, V022): agendador in-process. CONNECT, uso do schema e EXECUTE SO nas 3
-- funcoes bo_list_due_deletions(integer), bo_execute_deletion(uuid,smallint,bytea,text), bo_purge_expired_logs(text).
-- Nenhuma tabela, view, DML, DDL ou default privilege. Qualquer outra bo_* e revogada de novo (idempotente, qualquer ordem).
-- Funcoes ausentes (antes da V022) sao ignoradas; rode de novo depois de migrar (a V022 tambem concede, se o papel ja existir).
-- Executar como cifrai_admin no banco cifrai. Usado por infra/scripts/add-backoffice-scheduler-role.sh e pelo 01-roles.sh.
GRANT CONNECT ON DATABASE cifrai TO cifrai_scheduler;
GRANT USAGE ON SCHEMA cifrai TO cifrai_scheduler;
DO $$
DECLARE
    v record;
BEGIN
    FOR v IN
        SELECT p.oid::pg_catalog.regprocedure AS sig,
               p.proname IN ('bo_list_due_deletions', 'bo_execute_deletion', 'bo_purge_expired_logs') AS permitida
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'cifrai' AND p.proname LIKE 'bo\_%'
    LOOP
        IF v.permitida THEN
            EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO cifrai_scheduler', v.sig);
        ELSE
            EXECUTE pg_catalog.format('REVOKE EXECUTE ON FUNCTION %s FROM cifrai_scheduler', v.sig);
        END IF;
    END LOOP;
END
$$;
