-- F1-26.9 rodada 2 (N1, N2). ADR-0007; nao altera migracao aplicada (V016/V021 ficam como estao).
--
-- N1: o agendador in-process (exclusoes vencidas e purga de retencao) ganha o papel proprio cifrai_scheduler, so com EXECUTE em
--     bo_list_due_deletions, bo_execute_deletion e bo_purge_expired_logs (nenhuma tabela/view/DML/DDL). O cifrai_backoffice (HTTP do
--     admin) perde as duas funcoes que tinha. O papel e cluster-level e nasce em infra (como cifrai_backoffice/_ops); o GRANT aqui e
--     condicional a ele existir e infra/postgres/init/lib/ reaplica. bo_list_due_deletions existe porque o agendador nao le mais a
--     view admin_v_users (sem SELECT direto): devolve so ids vencidos, ate p_limit (1..500).
-- N2: bo_execute_deletion nao aceita mais o HMAC pronto do chamador. Recebe a CHAVE e calcula HMAC-SHA256(chave, lower(uuid)) aqui
--     (int_hmac_sha256, V021): o ledger so recebe o HMAC correto de user_id + chave. Chave < 16 bytes ou versao invalida = CA301.
--     A ORDEM DOS ARGUMENTOS MUDA de proposito (versao antes da chave): uma chamada antiga (uuid, bytea hmac, smallint, text) nao
--     resolve (42883) em vez de tratar o HMAC de 32 bytes como chave e gravar HMAC de HMAC no ledger (falha fechada).

-- N2. Assinatura nova. Nao ha como CREATE OR REPLACE (nomes de parametros mudam); DROP so da funcao, os GRANTs antigos somem junto.
DROP FUNCTION bo_execute_deletion(uuid, bytea, smallint, text);
CREATE FUNCTION bo_execute_deletion(p_user_id uuid, p_hmac_key_version smallint, p_hmac_key bytea, p_request_id text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_hmac       bytea;
    v_scheduled  timestamptz;
    v_requested  timestamptz;
    v_source     text;
    v_events     integer;
    v_auth       integer;
    v_batches    integer;
    v_expunged   integer;
BEGIN
    IF p_user_id IS NULL OR p_hmac_key IS NULL OR pg_catalog.octet_length(p_hmac_key) < 16
       OR p_hmac_key_version IS NULL OR p_hmac_key_version < 1 THEN
        RAISE EXCEPTION 'chave de HMAC de exclusao invalida' USING ERRCODE = 'CA301';
    END IF;
    v_hmac := cifrai.int_hmac_sha256(p_hmac_key, pg_catalog.convert_to(pg_catalog.lower(p_user_id::text), 'UTF8'));
    -- Ordem de locks: estado de progresso (o do sync) antes de users, como nas demais funcoes.
    PERFORM 1 FROM cifrai.user_progress_state s WHERE s.user_id = p_user_id FOR UPDATE;
    SELECT u.deletion_scheduled_for, u.deletion_requested_at, u.deletion_source
      INTO v_scheduled, v_requested, v_source
      FROM cifrai.users u WHERE u.id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN cifrai.int_deny(NULL, 'system.execute_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'USER_NOT_FOUND');
    END IF;
    IF v_scheduled IS NULL OR v_scheduled > now() THEN
        RETURN cifrai.int_deny(NULL, 'system.execute_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'NOT_DUE');
    END IF;

    SELECT count(*)::integer INTO v_events FROM cifrai.progress_events e WHERE e.user_id = p_user_id;

    INSERT INTO cifrai.deletion_ledger (user_hmac, hmac_key_version, requested_at, scheduled_for, source)
    VALUES (v_hmac, p_hmac_key_version, v_requested, v_scheduled, v_source)
    ON CONFLICT (hmac_key_version, user_hmac) DO NOTHING;

    UPDATE cifrai.user_auth_events a SET user_id = NULL, ip = NULL, user_agent = NULL WHERE a.user_id = p_user_id;
    GET DIAGNOSTICS v_auth = ROW_COUNT;
    UPDATE cifrai.sync_batches b SET user_id = NULL, ip = NULL, user_agent = NULL WHERE b.user_id = p_user_id;
    GET DIAGNOSTICS v_batches = ROW_COUNT;
    UPDATE cifrai.admin_audit_log l
       SET reason = NULL, details = '{}', pii_salt = NULL, expunged_at = now()
     WHERE l.target_user_id = p_user_id AND l.pii_digest IS NOT NULL AND l.expunged_at IS NULL;
    GET DIAGNOSTICS v_expunged = ROW_COUNT;

    DELETE FROM cifrai.users u WHERE u.id = p_user_id;

    PERFORM cifrai.int_audit_write(NULL, 'system.execute_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'ok',
        pg_catalog.jsonb_build_object('source', v_source, 'progress_events', v_events, 'auth_events_anonymized', v_auth,
                                      'sync_batches_anonymized', v_batches, 'audit_rows_expunged', v_expunged,
                                      'hmac_key_version', p_hmac_key_version));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'progress_events', v_events, 'auth_events_anonymized', v_auth,
                                         'sync_batches_anonymized', v_batches, 'audit_rows_expunged', v_expunged);
END
$$;
REVOKE ALL ON FUNCTION bo_execute_deletion(uuid, smallint, bytea, text) FROM PUBLIC;

-- N1. Lista de ids vencidos para o agendador (substitui o SELECT na view admin_v_users). Sem dado pessoal alem do id.
CREATE FUNCTION bo_list_due_deletions(p_limit integer) RETURNS uuid[]
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
        RAISE EXCEPTION 'limite invalido' USING ERRCODE = 'CA301';
    END IF;
    RETURN COALESCE((SELECT pg_catalog.array_agg(t.id ORDER BY t.deletion_scheduled_for, t.id)
                       FROM (SELECT u.id, u.deletion_scheduled_for FROM cifrai.users u
                              WHERE u.deletion_scheduled_for IS NOT NULL AND u.deletion_scheduled_for <= now()
                              ORDER BY u.deletion_scheduled_for, u.id LIMIT p_limit) t), ARRAY[]::uuid[]);
END
$$;
REVOKE ALL ON FUNCTION bo_list_due_deletions(integer) FROM PUBLIC;

-- Reapply (V021): mesmo corpo, so a chamada a bo_execute_deletion muda (agora entrega a chave, nao o HMAC).
CREATE OR REPLACE FUNCTION bo_reapply_deletion(p_user_id uuid, p_hmac_key bytea, p_hmac_key_version smallint, p_request_id text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_hmac   bytea;
    v_source text;
    v_res    jsonb;
BEGIN
    IF p_user_id IS NULL OR p_hmac_key IS NULL OR pg_catalog.octet_length(p_hmac_key) < 16
       OR p_hmac_key_version IS NULL OR p_hmac_key_version < 1 THEN
        RAISE EXCEPTION 'chave de HMAC de exclusao invalida' USING ERRCODE = 'CA301';
    END IF;
    v_hmac := cifrai.int_hmac_sha256(p_hmac_key, pg_catalog.convert_to(pg_catalog.lower(p_user_id::text), 'UTF8'));
    SELECT d.source INTO v_source FROM cifrai.deletion_ledger d
     WHERE d.hmac_key_version = p_hmac_key_version AND d.user_hmac = v_hmac;
    IF NOT FOUND THEN
        RETURN cifrai.int_deny(NULL, 'system.reapply_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'NOT_IN_LEDGER');
    END IF;
    UPDATE cifrai.users u
       SET disabled_at = COALESCE(u.disabled_at, now()), deletion_scheduled_for = now(), deletion_requested_at = now(),
           deletion_source = v_source, updated_at = now()
     WHERE u.id = p_user_id;
    IF NOT FOUND THEN
        RETURN cifrai.int_deny(NULL, 'system.reapply_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'USER_NOT_FOUND');
    END IF;
    v_res := cifrai.bo_execute_deletion(p_user_id, p_hmac_key_version, p_hmac_key, p_request_id);
    IF (v_res ->> 'ok')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'reaplicacao de exclusao recusada: %', v_res ->> 'code' USING ERRCODE = 'CA303';
    END IF;
    PERFORM cifrai.int_audit_write(NULL, 'system.reapply_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'ok',
        pg_catalog.jsonb_build_object('source', v_source));
    RETURN v_res;
END
$$;

-- N1. Privilegios. cifrai_backoffice perde a purga (a assinatura antiga de bo_execute_deletion ja foi dropada com seus GRANTs).
-- cifrai_scheduler e opcional (criado fora do Flyway); se faltar, infra/postgres/init/lib/ aplica.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice') THEN
        REVOKE EXECUTE ON FUNCTION cifrai.bo_purge_expired_logs(text) FROM cifrai_backoffice;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_scheduler') THEN
        GRANT USAGE ON SCHEMA cifrai TO cifrai_scheduler;
        GRANT EXECUTE ON FUNCTION cifrai.bo_list_due_deletions(integer) TO cifrai_scheduler;
        GRANT EXECUTE ON FUNCTION cifrai.bo_execute_deletion(uuid, smallint, bytea, text) TO cifrai_scheduler;
        GRANT EXECUTE ON FUNCTION cifrai.bo_purge_expired_logs(text) TO cifrai_scheduler;
    END IF;
END
$$;
