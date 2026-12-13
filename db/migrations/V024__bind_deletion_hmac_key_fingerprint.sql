-- F1-26.9 rodada 2 (N2, residuo): o banco calcula o HMAC do ledger com a chave recebida (V022), mas nao sabia se a chave era a
-- verdadeira: quem tivesse a senha de cifrai_scheduler gravaria HMAC com chave falsa. Esta migracao guarda UMA impressao digital
-- por versao de chave ("trust on first use" controlado): a primeira EXECUCAO bem-sucedida de uma versao registra a impressao; depois,
-- chave com impressao diferente para a mesma versao e recusada com {ok:false, code:'key_mismatch'} (auditado 'denied', sem expor valores).
-- Limite assumido: nao impede quem usar a PRIMEIRA execucao de uma versao nova com chave falsa (TOFU); a versao nova e uma operacao
-- planejada (rotacao), entao confira a impressao no registro de auditoria/ledger na rotacao.
-- Impressao = HMAC-SHA256(chave, rotulo fixo) e nao sha256(chave): separa o dominio (nao e a mesma funcao que alguem calcularia
-- sobre a chave em outro lugar) e nao coincide com nenhum valor que o resto do sistema derive da chave. Chave de alta entropia: a
-- impressao nao permite recuperar a chave.
-- Nao altera V001..V023. Compativel com a API anterior (mesma assinatura das funcoes, so ganha a recusa key_mismatch).

CREATE TABLE deletion_hmac_key_fingerprints (
    key_version smallint    NOT NULL,
    fingerprint bytea       NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_deletion_hmac_key_fingerprints PRIMARY KEY (key_version),
    CONSTRAINT ck_deletion_hmac_key_fingerprints_version CHECK (key_version >= 1),
    CONSTRAINT ck_deletion_hmac_key_fingerprints_fp_len CHECK (octet_length(fingerprint) = 32)
);
REVOKE ALL ON TABLE deletion_hmac_key_fingerprints FROM PUBLIC;
-- cifrai_app: o ALTER DEFAULT PRIVILEGES (V001) concederia DML; esta tabela e interna. Papeis de infra nao recebem nada.
DO $$
BEGIN
    EXECUTE 'REVOKE ALL ON TABLE cifrai.deletion_hmac_key_fingerprints FROM cifrai_app';
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_scheduler') THEN
        EXECUTE 'REVOKE ALL ON TABLE cifrai.deletion_hmac_key_fingerprints FROM cifrai_scheduler';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice') THEN
        EXECUTE 'REVOKE ALL ON TABLE cifrai.deletion_hmac_key_fingerprints FROM cifrai_backoffice';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice_ops') THEN
        EXECUTE 'REVOKE ALL ON TABLE cifrai.deletion_hmac_key_fingerprints FROM cifrai_backoffice_ops';
    END IF;
END
$$;

-- Auxiliar interna (SECURITY DEFINER, sem GRANT a ninguem). p_register=false so confere; true registra se a versao e nova.
-- Devolve true se a chave confere (ou foi registrada), false se a impressao difere. Duas primeiras chamadas concorrentes:
-- o ON CONFLICT serializa e a segunda confere contra a vencedora.
CREATE FUNCTION int_deletion_key_check(p_version smallint, p_key bytea, p_register boolean) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_fp  bytea;
    v_cur bytea;
BEGIN
    v_fp := cifrai.int_hmac_sha256(p_key, pg_catalog.convert_to('cifrai.deletion-hmac-key.fingerprint.v1', 'UTF8'));
    IF p_register THEN
        INSERT INTO cifrai.deletion_hmac_key_fingerprints (key_version, fingerprint) VALUES (p_version, v_fp)
        ON CONFLICT (key_version) DO NOTHING;
    END IF;
    SELECT f.fingerprint INTO v_cur FROM cifrai.deletion_hmac_key_fingerprints f WHERE f.key_version = p_version;
    RETURN v_cur IS NULL OR v_cur = v_fp;
END
$$;
REVOKE ALL ON FUNCTION int_deletion_key_check(smallint, bytea, boolean) FROM PUBLIC;

-- bo_execute_deletion: mesma assinatura e corpo da V022; confere a chave antes de tocar em qualquer coisa (so confere) e registra a
-- impressao imediatamente antes de gravar o ledger (so execucao real registra; NOT_DUE/USER_NOT_FOUND nao "envenenam" a versao).
CREATE OR REPLACE FUNCTION bo_execute_deletion(p_user_id uuid, p_hmac_key_version smallint, p_hmac_key bytea, p_request_id text)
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
    IF NOT cifrai.int_deletion_key_check(p_hmac_key_version, p_hmac_key, false) THEN
        RETURN cifrai.int_deny(NULL, 'system.execute_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'key_mismatch');
    END IF;
    v_hmac := cifrai.int_hmac_sha256(p_hmac_key, pg_catalog.convert_to(pg_catalog.lower(p_user_id::text), 'UTF8'));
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
    -- Registra (ou reconfere, se outra transacao registrou agora). Nada foi alterado ate aqui.
    IF NOT cifrai.int_deletion_key_check(p_hmac_key_version, p_hmac_key, true) THEN
        RETURN cifrai.int_deny(NULL, 'system.execute_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'key_mismatch');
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

-- bo_reapply_deletion: mesma assinatura da V022; confere a impressao (so confere) antes de consultar o ledger e devolve
-- key_mismatch em vez de CA303. O ledger_match (V021) recebe HMACs prontos, nao chave: nao muda.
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
    IF NOT cifrai.int_deletion_key_check(p_hmac_key_version, p_hmac_key, false) THEN
        RETURN cifrai.int_deny(NULL, 'system.reapply_deletion', p_user_id, NULL, p_request_id, NULL, NULL, 'key_mismatch');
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
