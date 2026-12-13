-- F1-26.6c (ADR-0007): leitura do admin logado por (admin_id, sessao), para /admin-api/me e o step-up nao dependerem de
-- cache em memoria do e-mail. Mesmo padrao da V016: SECURITY DEFINER, search_path fixo, sem SQL dinamico, a sessao e
-- conferida contra o admin (int_actor_error: revogada/expirada/outro admin/conta inativa = SESSION_INVALID), recusa
-- grava auditoria 'denied' e devolve {ok:false, code}. Sucesso NAO audita (leitura de rotina do proprio admin, a cada request).
-- NAO devolve password_hash nem recovery_code_hashes. totp_secret_enc segue cifrado (AES-GCM, ADMIN_TOTP_KEY) em base64
-- (jsonb nao carrega bytea). Login continua usando bo_login_lookup (por e-mail, sem sessao).
CREATE FUNCTION bo_admin_get(p_admin_id uuid, p_session_id uuid, p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err text;
    v_row record;
BEGIN
    v_err := cifrai.int_actor_error(p_admin_id, p_session_id, false);
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.get', NULL, NULL, p_request_id, p_ip, p_ua, v_err);
    END IF;
    SELECT a.id, a.email, a.role, a.totp_secret_enc, a.last_login_at, a.created_at, se.stepup_at
      INTO v_row
      FROM cifrai.admin_accounts a
      JOIN cifrai.admin_sessions se ON se.admin_id = a.id AND se.id = p_session_id
     WHERE a.id = p_admin_id;
    RETURN pg_catalog.jsonb_build_object(
        'ok', true,
        'admin_id', v_row.id,
        'email', v_row.email,
        'role', v_row.role,
        'totp_secret_enc_b64', pg_catalog.encode(v_row.totp_secret_enc, 'base64'),
        'stepup_at', v_row.stepup_at,
        'last_login_at', v_row.last_login_at,
        'created_at', v_row.created_at);
END
$$;

REVOKE ALL ON FUNCTION bo_admin_get(uuid, uuid, text, inet, text) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice') THEN
        GRANT EXECUTE ON FUNCTION cifrai.bo_admin_get(uuid, uuid, text, inet, text) TO cifrai_backoffice;
    END IF;
END
$$;
