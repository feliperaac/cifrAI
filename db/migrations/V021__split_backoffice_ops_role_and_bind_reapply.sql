-- F1-26.9 (revisao de seguranca: A2, M1, B1). ADR-0007, nao altera migracao aplicada (V016/V020 ficam como estao).
--
-- A2: funcoes de operacao por CLI saem do cifrai_backoffice (o pool do processo HTTP) e vao para o papel novo
--     cifrai_backoffice_ops, cuja senha so existe no shell da VM. O papel e cluster-level: nasce em infra (init/script, como o
--     cifrai_backoffice), nao aqui (o dono do schema nao tem CREATEROLE). Como nas V015/V016/V019, o GRANT e condicional a ele existir;
--     infra/postgres/init/lib/ reaplica. SO-CLI (EXECUTE so do ops): bo_account_create, bo_account_activate, bo_admin_reset_totp,
--     bo_deletion_ledger_match, bo_reapply_deletion, bo_audit_verify. Continuam no cifrai_backoffice (API/agendador in-process):
--     as demais bo_*, inclusive bo_execute_deletion e bo_purge_expired_logs (executor e purga de retencao).
-- M1: bo_reapply_deletion passa a calcular o HMAC dentro do banco a partir do user_id e da chave informada (HMAC-SHA256 do
--     UUID em minusculas, igual ao Node), em vez de aceitar um HMAC "qualquer que esteja no ledger". Par user_id/HMAC casado
--     por construcao. A chave viaja como parametro ligado so na conexao do ops (nao logar parametros desse papel).
-- B1: bo_cancel_deletion so limpa disabled_at se a desativacao veio do proprio agendamento (mesmo CASE do titular).

-- HMAC-SHA256 (RFC 2104) em SQL puro sobre sha256() do nucleo: sem extensao (pgcrypto nao instalada). Auxiliar interna.
CREATE FUNCTION int_hmac_sha256(p_key bytea, p_msg bytea) RETURNS bytea
LANGUAGE plpgsql IMMUTABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_k     bytea := p_key;
    v_ipad  bytea;
    v_opad  bytea;
    i       integer;
BEGIN
    IF pg_catalog.octet_length(v_k) > 64 THEN
        v_k := pg_catalog.sha256(v_k);
    END IF;
    v_k := v_k || pg_catalog.decode(pg_catalog.repeat('00', 64 - pg_catalog.octet_length(v_k)), 'hex');
    v_ipad := v_k;
    v_opad := v_k;
    FOR i IN 0..63 LOOP
        v_ipad := pg_catalog.set_byte(v_ipad, i, pg_catalog.get_byte(v_k, i) # 54);   -- 0x36
        v_opad := pg_catalog.set_byte(v_opad, i, pg_catalog.get_byte(v_k, i) # 92);   -- 0x5c
    END LOOP;
    RETURN pg_catalog.sha256(v_opad || pg_catalog.sha256(v_ipad || p_msg));
END
$$;
REVOKE ALL ON FUNCTION int_hmac_sha256(bytea, bytea) FROM PUBLIC;

-- M1. Assinatura nova (a antiga recebia o HMAC pronto e nao o amarrava ao user_id).
DROP FUNCTION bo_reapply_deletion(uuid, bytea, smallint, text);
CREATE FUNCTION bo_reapply_deletion(p_user_id uuid, p_hmac_key bytea, p_hmac_key_version smallint, p_request_id text)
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
    v_res := cifrai.bo_execute_deletion(p_user_id, v_hmac, p_hmac_key_version, p_request_id);
    IF (v_res ->> 'ok')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'reaplicacao de exclusao recusada: %', v_res ->> 'code' USING ERRCODE = 'CA303';
    END IF;
    PERFORM cifrai.int_audit_write(NULL, 'system.reapply_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'ok',
        pg_catalog.jsonb_build_object('source', v_source));
    RETURN v_res;
END
$$;
REVOKE ALL ON FUNCTION bo_reapply_deletion(uuid, bytea, smallint, text) FROM PUBLIC;

-- B1. Mesmo corpo da V016, so o disabled_at muda: conta desativada por outro motivo (abuso, admin) continua desativada.
CREATE OR REPLACE FUNCTION bo_cancel_deletion(p_admin_id uuid, p_session_id uuid, p_target uuid, p_reason text,
                                              p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err       text;
    v_scheduled timestamptz;
BEGIN
    v_err := cifrai.int_guard(p_admin_id, p_session_id, p_reason, p_target);
    IF v_err IS NULL THEN
        SELECT u.deletion_scheduled_for INTO v_scheduled FROM cifrai.users u WHERE u.id = p_target;
        IF v_scheduled IS NULL THEN
            v_err := 'NOT_SCHEDULED';
        END IF;
    END IF;
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.cancel_deletion', p_target, p_reason, p_request_id, p_ip, p_ua, v_err);
    END IF;
    UPDATE cifrai.users u
       SET deletion_scheduled_for = NULL, deletion_requested_at = NULL, deletion_source = NULL,
           disabled_at = CASE WHEN u.disabled_at = u.deletion_requested_at THEN NULL ELSE u.disabled_at END,
           updated_at = now()
     WHERE u.id = p_target;
    INSERT INTO cifrai.user_auth_events (user_id, event_type) VALUES (p_target, 'deletion_cancelled');
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.cancel_deletion', p_target, p_reason, p_request_id, p_ip, p_ua, 'ok', '{}'::jsonb);
    RETURN pg_catalog.jsonb_build_object('ok', true);
END
$$;

-- A2. Privilegios. Os dois papeis sao opcionais (criados fora do Flyway); se faltarem, infra/postgres/init/lib/ aplica.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice') THEN
        REVOKE EXECUTE ON FUNCTION cifrai.bo_account_create(text, text, text) FROM cifrai_backoffice;
        REVOKE EXECUTE ON FUNCTION cifrai.bo_account_activate(uuid, bytea, text[], text) FROM cifrai_backoffice;
        REVOKE EXECUTE ON FUNCTION cifrai.bo_admin_reset_totp(uuid, bytea, text[], text) FROM cifrai_backoffice;
        REVOKE EXECUTE ON FUNCTION cifrai.bo_deletion_ledger_match(smallint, bytea[]) FROM cifrai_backoffice;
        REVOKE EXECUTE ON FUNCTION cifrai.bo_audit_verify(text) FROM cifrai_backoffice;
        -- bo_reapply_deletion nova nasce sem GRANT ao cifrai_backoffice.
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice_ops') THEN
        GRANT USAGE ON SCHEMA cifrai TO cifrai_backoffice_ops;
        GRANT EXECUTE ON FUNCTION cifrai.bo_account_create(text, text, text) TO cifrai_backoffice_ops;
        GRANT EXECUTE ON FUNCTION cifrai.bo_account_activate(uuid, bytea, text[], text) TO cifrai_backoffice_ops;
        GRANT EXECUTE ON FUNCTION cifrai.bo_admin_reset_totp(uuid, bytea, text[], text) TO cifrai_backoffice_ops;
        GRANT EXECUTE ON FUNCTION cifrai.bo_deletion_ledger_match(smallint, bytea[]) TO cifrai_backoffice_ops;
        GRANT EXECUTE ON FUNCTION cifrai.bo_reapply_deletion(uuid, bytea, smallint, text) TO cifrai_backoffice_ops;
        GRANT EXECUTE ON FUNCTION cifrai.bo_audit_verify(text) TO cifrai_backoffice_ops;
    END IF;
END
$$;
