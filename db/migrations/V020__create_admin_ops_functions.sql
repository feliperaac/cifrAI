-- F1-26.6f (ADR-0007): funcoes das rotinas operacionais (CLI do back-office), todas SECURITY DEFINER, search_path fixo,
-- sem SQL dinamico, REVOKE FROM PUBLIC e GRANT EXECUTE so a cifrai_backoffice. Nao alteram nenhum objeto existente.
--   bo_audit_verify          verifica a cadeia de hash da auditoria (verify-audit); devolve so contagem e a 1a quebra
--   bo_admin_reset_totp      troca segredo TOTP e recovery codes de um admin e revoga as sessoes (reset-totp)
--   bo_deletion_ledger_match quais HMACs de uma lista estao no ledger (reapply-deletions), sem expor o ledger
--   bo_reapply_deletion      reexecuta a exclusao de uma conta restaurada de backup, SO se o HMAC dela esta no ledger

-- Primeira linha cuja cadeia nao confere: seq fora de ordem/com falha, prev_hash diferente do row_hash anterior (genesis =
-- 32 bytes zero) ou row_hash diferente do recalculado. Uma unica instrucao = um snapshot. Nao devolve hash nem dado da linha.
CREATE FUNCTION bo_audit_verify(p_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_rows  bigint;
    v_seq   bigint;
    v_why   text;
BEGIN
    SELECT count(*), min(x.chain_seq) FILTER (WHERE x.why IS NOT NULL),
           (array_agg(x.why ORDER BY x.chain_seq) FILTER (WHERE x.why IS NOT NULL))[1]
      INTO v_rows, v_seq, v_why
      FROM (
        SELECT l.chain_seq,
               CASE
                 WHEN l.prev_seq IS NULL AND (l.chain_seq <> 1 OR l.prev_hash <> pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex'))
                   THEN 'BAD_GENESIS'
                 WHEN l.prev_seq IS NOT NULL AND l.chain_seq <> l.prev_seq + 1 THEN 'SEQ_GAP'
                 WHEN l.prev_seq IS NOT NULL AND l.prev_hash <> l.prev_row_hash THEN 'PREV_HASH_MISMATCH'
                 WHEN l.row_hash <> l.calc THEN 'ROW_HASH_MISMATCH'
               END AS why
          FROM (
            SELECT a.chain_seq, a.prev_hash, a.row_hash, cifrai.admin_audit_hash(a) AS calc,
                   pg_catalog.lag(a.chain_seq) OVER (ORDER BY a.chain_seq) AS prev_seq,
                   pg_catalog.lag(a.row_hash) OVER (ORDER BY a.chain_seq) AS prev_row_hash
              FROM cifrai.admin_audit_log a
          ) l
      ) x;
    PERFORM cifrai.int_audit_write(NULL, 'system.audit_verify', NULL, NULL, p_request_id, NULL, NULL, 'ok',
        pg_catalog.jsonb_build_object('rows', v_rows, 'intact', v_seq IS NULL, 'first_break_seq', v_seq));
    RETURN pg_catalog.jsonb_build_object('ok', v_seq IS NULL, 'rows', v_rows, 'first_break_seq', v_seq, 'reason', v_why);
END
$$;

-- O segredo ja vem cifrado (AES-GCM com o admin_id como AAD, ADMIN_TOTP_KEY fica no processo). Zera o anti-replay do passo,
-- substitui os recovery codes e revoga TODAS as sessoes do admin. Conta inexistente/nao ativada/desativada = recusa auditada.
CREATE FUNCTION bo_admin_reset_totp(p_admin_id uuid, p_totp_secret_enc bytea, p_recovery_code_hashes text[],
                                    p_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_act timestamptz;
    v_dis timestamptz;
    v_found boolean;
    v_n   integer;
BEGIN
    IF p_totp_secret_enc IS NULL OR p_recovery_code_hashes IS NULL OR pg_catalog.cardinality(p_recovery_code_hashes) < 1 THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.totp_reset', NULL, NULL, p_request_id, NULL, NULL, 'INVALID_ARGUMENT');
    END IF;
    SELECT true, a.activated_at, a.disabled_at INTO v_found, v_act, v_dis
      FROM cifrai.admin_accounts a WHERE a.id = p_admin_id FOR UPDATE;
    IF v_found IS NOT TRUE THEN
        RETURN cifrai.int_deny(NULL, 'admin.totp_reset', NULL, NULL, p_request_id, NULL, NULL, 'ADMIN_NOT_FOUND');
    END IF;
    IF v_act IS NULL OR v_dis IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.totp_reset', NULL, NULL, p_request_id, NULL, NULL, 'ADMIN_NOT_ACTIVE');
    END IF;
    UPDATE cifrai.admin_accounts a
       SET totp_secret_enc = p_totp_secret_enc, recovery_code_hashes = p_recovery_code_hashes, totp_last_step = NULL,
           updated_at = now()
     WHERE a.id = p_admin_id;
    UPDATE cifrai.admin_sessions s SET revoked_at = now() WHERE s.admin_id = p_admin_id AND s.revoked_at IS NULL;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.totp_reset', NULL, NULL, p_request_id, NULL, NULL, 'ok',
        pg_catalog.jsonb_build_object('sessions_revoked', v_n, 'recovery_codes', pg_catalog.cardinality(p_recovery_code_hashes)));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'sessions_revoked', v_n);
END
$$;

-- Devolve so os HMACs (da versao de chave dada) que existem no ledger. Lote limitado (CA302) para nao virar leitura em massa.
CREATE FUNCTION bo_deletion_ledger_match(p_hmac_key_version smallint, p_hmacs bytea[]) RETURNS SETOF bytea
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_hmacs IS NULL OR pg_catalog.cardinality(p_hmacs) > 1000 THEN
        RAISE EXCEPTION 'lote de HMACs grande demais' USING ERRCODE = 'CA302';
    END IF;
    RETURN QUERY
        SELECT d.user_hmac FROM cifrai.deletion_ledger d
         WHERE d.hmac_key_version = p_hmac_key_version AND d.user_hmac = ANY (p_hmacs);
END
$$;

-- Reaplica a exclusao de quem o ledger diz que foi excluido mas voltou num restore. Sem HMAC no ledger = recusa (nunca apaga
-- conta que nao foi excluida). Reusa bo_execute_deletion (mesma anonimizacao, expurgo e DELETE em cascata).
CREATE FUNCTION bo_reapply_deletion(p_user_id uuid, p_user_hmac bytea, p_hmac_key_version smallint, p_request_id text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_source text;
    v_res    jsonb;
BEGIN
    IF p_user_hmac IS NULL OR pg_catalog.octet_length(p_user_hmac) <> 32 OR p_hmac_key_version IS NULL OR p_hmac_key_version < 1 THEN
        RAISE EXCEPTION 'HMAC de exclusao invalido' USING ERRCODE = 'CA301';
    END IF;
    SELECT d.source INTO v_source FROM cifrai.deletion_ledger d
     WHERE d.hmac_key_version = p_hmac_key_version AND d.user_hmac = p_user_hmac;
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
    v_res := cifrai.bo_execute_deletion(p_user_id, p_user_hmac, p_hmac_key_version, p_request_id);
    IF (v_res ->> 'ok')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'reaplicacao de exclusao recusada: %', v_res ->> 'code' USING ERRCODE = 'CA303';
    END IF;
    PERFORM cifrai.int_audit_write(NULL, 'system.reapply_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'ok',
        pg_catalog.jsonb_build_object('source', v_source));
    RETURN v_res;
END
$$;

REVOKE ALL ON FUNCTION bo_audit_verify(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION bo_admin_reset_totp(uuid, bytea, text[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION bo_deletion_ledger_match(smallint, bytea[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION bo_reapply_deletion(uuid, bytea, smallint, text) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice') THEN
        GRANT EXECUTE ON FUNCTION cifrai.bo_audit_verify(text) TO cifrai_backoffice;
        GRANT EXECUTE ON FUNCTION cifrai.bo_admin_reset_totp(uuid, bytea, text[], text) TO cifrai_backoffice;
        GRANT EXECUTE ON FUNCTION cifrai.bo_deletion_ledger_match(smallint, bytea[]) TO cifrai_backoffice;
        GRANT EXECUTE ON FUNCTION cifrai.bo_reapply_deletion(uuid, bytea, smallint, text) TO cifrai_backoffice;
    END IF;
END
$$;
