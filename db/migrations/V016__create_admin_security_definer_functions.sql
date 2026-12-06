-- ADR-0007 (F1-26.2): funcoes SECURITY DEFINER da suite de administracao e do sync, mais as colunas de apoio.
-- Regras (ADR-0007, "Decisoes finais" 2): SET search_path = pg_catalog, pg_temp em TODA funcao; objetos do projeto sempre
-- qualificados (cifrai.*); nenhum SQL dinamico; REVOKE ALL FROM PUBLIC e GRANT EXECUTE so ao papel certo; acao e auditoria na
-- MESMA transacao (nenhuma funcao tem bloco EXCEPTION: falha em qualquer ponto desfaz tudo, auditoria inclusive).
-- Prefixos: bo_* = so cifrai_backoffice; sync_* = so cifrai_app; int_* = auxiliares internas (ninguem executa direto).
-- Convencao de retorno das acoes do admin: jsonb {ok, code?, ...}. Recusas esperadas (sessao invalida, step-up ausente,
-- motivo invalido, alvo inexistente, estado incompativel) gravam auditoria result='denied' e RETORNAM ok=false (a transacao
-- precisa dar COMMIT para a trilha persistir). Erro inesperado = excecao = rollback total.
-- SQLSTATE proprios: CA001 auditoria imutavel (V014); CA110 desfecho de login invalido; CA201 arrays do sync de tamanhos
-- diferentes; CA202 lote do sync grande demais; CA301 HMAC de exclusao invalido.

-- ---------------------------------------------------------------------------------------------------------------------
-- 1. Colunas de apoio (todas nulas ou com DEFAULT constante: compativel com a API anterior)
-- ---------------------------------------------------------------------------------------------------------------------
-- Quem pediu a exclusao e quando (o deletion_ledger precisa de requested_at/source). A API do usuario (F1-26.5) grava os tres
-- campos juntos com deletion_scheduled_for; o CHECK impede estado parcial.
ALTER TABLE users ADD COLUMN deletion_requested_at timestamptz NULL;
ALTER TABLE users ADD COLUMN deletion_source varchar(8) NULL;
ALTER TABLE users ADD CONSTRAINT ck_users_deletion_source CHECK (deletion_source IS NULL OR deletion_source IN ('self', 'admin'));
ALTER TABLE users ADD CONSTRAINT ck_users_deletion_meta CHECK (
    (deletion_scheduled_for IS NULL) = (deletion_requested_at IS NULL)
    AND (deletion_scheduled_for IS NULL) = (deletion_source IS NULL));

-- Contrato com a F1-26.3: depois de bo_undo_progress_reset as projecoes (user_progress_state e tabelas filhas) NAO refletem
-- os eventos restaurados. Enquanto rebuild_pending = true, quem le o estado (GET /v1/progress, sync) deve reconstruir por
-- replay sob FOR UPDATE do user_progress_state e so entao limpar o flag.
ALTER TABLE user_progress_state ADD COLUMN rebuild_pending boolean NOT NULL DEFAULT false;

-- Auditoria: expurgo LGPD sem quebrar o hash encadeado. pii_digest = sha256(sal || reason || details) e entra no row_hash no
-- lugar de reason/details; o sal (aleatorio, nunca exposto) e apagado no expurgo, entao o digest deixa de ser verificavel e de
-- ser forcavel por dicionario, mas a cadeia continua conferivel. Linhas antigas (pii_digest NULL) seguem a formula anterior.
ALTER TABLE admin_audit_log ADD COLUMN pii_salt uuid NULL;
ALTER TABLE admin_audit_log ADD COLUMN pii_digest bytea NULL;
ALTER TABLE admin_audit_log ADD COLUMN expunged_at timestamptz NULL;
ALTER TABLE admin_audit_log ADD CONSTRAINT ck_admin_audit_log_pii_digest_len CHECK (pii_digest IS NULL OR octet_length(pii_digest) = 32);

CREATE OR REPLACE FUNCTION admin_audit_hash(r cifrai.admin_audit_log) RETURNS bytea
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE WHEN r.pii_digest IS NULL THEN
        pg_catalog.sha256(
            r.prev_hash || pg_catalog.convert_to(
                pg_catalog.jsonb_build_object(
                    'id', r.id,
                    'chain_seq', r.chain_seq,
                    'occurred_at', pg_catalog.to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                    'admin_id', r.admin_id,
                    'action', r.action,
                    'target_user_id', r.target_user_id,
                    'reason', r.reason,
                    'request_id', r.request_id,
                    'ip', pg_catalog.host(r.ip),
                    'user_agent', r.user_agent,
                    'result', r.result,
                    'details', r.details
                )::pg_catalog.text,
                'UTF8'))
    ELSE
        pg_catalog.sha256(
            r.prev_hash || pg_catalog.convert_to(
                pg_catalog.jsonb_build_object(
                    'v', 2,
                    'id', r.id,
                    'chain_seq', r.chain_seq,
                    'occurred_at', pg_catalog.to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                    'admin_id', r.admin_id,
                    'action', r.action,
                    'target_user_id', r.target_user_id,
                    'request_id', r.request_id,
                    'ip', pg_catalog.host(r.ip),
                    'user_agent', r.user_agent,
                    'result', r.result,
                    'pii_digest', pg_catalog.encode(r.pii_digest, 'hex')
                )::pg_catalog.text,
                'UTF8'))
    END
$$;

CREATE OR REPLACE FUNCTION admin_audit_log_chain() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_last_seq  bigint;
    v_last_hash bytea;
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(7007001);
    SELECT l.chain_seq, l.row_hash
      INTO v_last_seq, v_last_hash
      FROM cifrai.admin_audit_log l
     ORDER BY l.chain_seq DESC
     LIMIT 1;
    IF FOUND THEN
        NEW.chain_seq := v_last_seq + 1;
        NEW.prev_hash := v_last_hash;
    ELSE
        NEW.chain_seq := 1;
        NEW.prev_hash := pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex');
    END IF;
    NEW.pii_salt := pg_catalog.gen_random_uuid();
    NEW.pii_digest := pg_catalog.sha256(pg_catalog.convert_to(
        pg_catalog.jsonb_build_object('salt', NEW.pii_salt, 'reason', NEW.reason, 'details', NEW.details)::pg_catalog.text,
        'UTF8'));
    NEW.expunged_at := NULL;
    NEW.row_hash := pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex');
    NEW.row_hash := cifrai.admin_audit_hash(NEW);
    RETURN NEW;
END
$$;

-- Unica excecao ao append-only: o expurgo LGPD (reason -> NULL, details -> '{}', sal apagado, expunged_at preenchido), com
-- TODAS as demais colunas inalteradas (row_hash incluso: ele cobre pii_digest, nao reason/details). So passa quando o UPDATE
-- vem de dentro de uma funcao SECURITY DEFINER chamada por OUTRO papel (session_user <> current_user). Sessao direta do dono
-- (cifrai_mig) continua barrada, que e o que o criterio de aceite exige; DELETE e TRUNCATE nunca passam.
CREATE OR REPLACE FUNCTION admin_audit_log_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF session_user <> current_user THEN
            IF OLD.expunged_at IS NULL AND NEW.expunged_at IS NOT NULL
               AND NEW.reason IS NULL AND NEW.details = '{}' AND NEW.pii_salt IS NULL
               AND OLD.pii_digest IS NOT NULL
               AND (OLD.id, OLD.chain_seq, OLD.occurred_at, OLD.admin_id, OLD.action, OLD.target_user_id, OLD.request_id,
                    OLD.ip, OLD.user_agent, OLD.result, OLD.prev_hash, OLD.row_hash, OLD.pii_digest)
                   IS NOT DISTINCT FROM
                   (NEW.id, NEW.chain_seq, NEW.occurred_at, NEW.admin_id, NEW.action, NEW.target_user_id, NEW.request_id,
                    NEW.ip, NEW.user_agent, NEW.result, NEW.prev_hash, NEW.row_hash, NEW.pii_digest)
            THEN
                RETURN NEW;
            END IF;
        END IF;
    END IF;
    RAISE EXCEPTION 'admin_audit_log e append-only (% bloqueado)', TG_OP USING ERRCODE = 'CA001';
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 2. Auxiliares internas (int_*): so chamadas por outras funcoes do dono; ninguem tem EXECUTE
-- ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION int_audit_write(p_admin_id uuid, p_action text, p_target uuid, p_reason text, p_request_id text,
                                p_ip inet, p_ua text, p_result text, p_details jsonb) RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id bigint;
BEGIN
    INSERT INTO cifrai.admin_audit_log
        (admin_id, action, target_user_id, reason, request_id, ip, user_agent, result, details, prev_hash, row_hash)
    VALUES
        (p_admin_id, p_action, p_target, NULLIF(LEFT(p_reason, 500), ''), LEFT(p_request_id, 64), p_ip, LEFT(p_ua, 200),
         p_result, COALESCE(p_details, '{}'::jsonb)::text,
         pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex'), pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex'))
    RETURNING id INTO v_id;
    RETURN v_id;
END
$$;

-- NULL = sessao valida (e, se pedido, owner com step-up de ate 5 min). O admin_id vem do chamador mas e conferido contra a
-- sessao: sessao de outro admin, revogada, expirada (ociosa 15 min / absoluta 8 h) ou de conta inativa = SESSION_INVALID.
CREATE FUNCTION int_actor_error(p_admin_id uuid, p_session_id uuid, p_need_stepup boolean) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_role    text;
    v_stepup  timestamptz;
BEGIN
    SELECT a.role, se.stepup_at
      INTO v_role, v_stepup
      FROM cifrai.admin_sessions se
      JOIN cifrai.admin_accounts a ON a.id = se.admin_id
     WHERE se.id = p_session_id
       AND se.admin_id = p_admin_id
       AND se.revoked_at IS NULL
       AND se.expires_at > now()
       AND se.absolute_expires_at > now()
       AND a.activated_at IS NOT NULL
       AND a.disabled_at IS NULL;
    IF NOT FOUND THEN
        RETURN 'SESSION_INVALID';
    END IF;
    IF p_need_stepup THEN
        IF v_role <> 'owner' THEN
            RETURN 'FORBIDDEN';
        END IF;
        IF v_stepup IS NULL OR v_stepup < now() - INTERVAL '5 minutes' THEN
            RETURN 'STEP_UP_REQUIRED';
        END IF;
    END IF;
    RETURN NULL;
END
$$;

-- Guarda comum das acoes destrutivas: sessao + step-up, motivo (10..500 caracteres) e alvo existente (travado
-- FOR NO KEY UPDATE: nao conflita com o FOR KEY SHARE que o sync toma em users ao inserir eventos, sem risco de deadlock).
CREATE FUNCTION int_guard(p_admin_id uuid, p_session_id uuid, p_reason text, p_target uuid) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err text;
BEGIN
    v_err := cifrai.int_actor_error(p_admin_id, p_session_id, true);
    IF v_err IS NOT NULL THEN
        RETURN v_err;
    END IF;
    IF p_reason IS NULL OR char_length(btrim(p_reason)) < 10 OR char_length(p_reason) > 500 THEN
        RETURN 'REASON_INVALID';
    END IF;
    IF p_target IS NOT NULL THEN
        PERFORM 1 FROM cifrai.users u WHERE u.id = p_target FOR NO KEY UPDATE;
        IF NOT FOUND THEN
            RETURN 'USER_NOT_FOUND';
        END IF;
    END IF;
    RETURN NULL;
END
$$;

CREATE FUNCTION int_deny(p_admin_id uuid, p_action text, p_target uuid, p_reason text, p_request_id text,
                         p_ip inet, p_ua text, p_code text) RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    PERFORM cifrai.int_audit_write(p_admin_id, p_action, p_target, p_reason, p_request_id, p_ip, p_ua, 'denied',
                                   pg_catalog.jsonb_build_object('code', p_code));
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', p_code);
END
$$;

CREATE FUNCTION int_revoke_user_sessions(p_user_id uuid) RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_n integer;
BEGIN
    UPDATE cifrai.sessions s SET revoked_at = now() WHERE s.user_id = p_user_id AND s.revoked_at IS NULL;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 3. Acoes do admin sobre contas (cifrai_backoffice). Assinatura comum: (admin, sessao, alvo, motivo, request_id, ip, ua).
--    Todas exigem sessao valida, role owner, step-up <= 5 min e motivo 10..500 caracteres (validados AQUI, no banco).
-- ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION bo_revoke_sessions(p_admin_id uuid, p_session_id uuid, p_target uuid, p_reason text,
                                   p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err text;
    v_n   integer;
BEGIN
    v_err := cifrai.int_guard(p_admin_id, p_session_id, p_reason, p_target);
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.revoke_sessions', p_target, p_reason, p_request_id, p_ip, p_ua, v_err);
    END IF;
    v_n := cifrai.int_revoke_user_sessions(p_target);
    INSERT INTO cifrai.user_auth_events (user_id, event_type) VALUES (p_target, 'sessions_revoked');
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.revoke_sessions', p_target, p_reason, p_request_id, p_ip, p_ua, 'ok',
                                   pg_catalog.jsonb_build_object('revoked', v_n));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'revoked', v_n);
END
$$;

CREATE FUNCTION bo_disable_user(p_admin_id uuid, p_session_id uuid, p_target uuid, p_reason text,
                                p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err      text;
    v_disabled timestamptz;
    v_n        integer;
BEGIN
    v_err := cifrai.int_guard(p_admin_id, p_session_id, p_reason, p_target);
    IF v_err IS NULL THEN
        SELECT u.disabled_at INTO v_disabled FROM cifrai.users u WHERE u.id = p_target;
        IF v_disabled IS NOT NULL THEN
            v_err := 'ALREADY_DISABLED';
        END IF;
    END IF;
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.disable_user', p_target, p_reason, p_request_id, p_ip, p_ua, v_err);
    END IF;
    UPDATE cifrai.users u SET disabled_at = now(), updated_at = now() WHERE u.id = p_target;
    v_n := cifrai.int_revoke_user_sessions(p_target);
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.disable_user', p_target, p_reason, p_request_id, p_ip, p_ua, 'ok',
                                   pg_catalog.jsonb_build_object('revoked', v_n));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'revoked', v_n);
END
$$;

CREATE FUNCTION bo_enable_user(p_admin_id uuid, p_session_id uuid, p_target uuid, p_reason text,
                               p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err       text;
    v_disabled  timestamptz;
    v_scheduled timestamptz;
BEGIN
    v_err := cifrai.int_guard(p_admin_id, p_session_id, p_reason, p_target);
    IF v_err IS NULL THEN
        SELECT u.disabled_at, u.deletion_scheduled_for INTO v_disabled, v_scheduled FROM cifrai.users u WHERE u.id = p_target;
        IF v_scheduled IS NOT NULL THEN
            v_err := 'PENDING_DELETION';
        ELSIF v_disabled IS NULL THEN
            v_err := 'NOT_DISABLED';
        END IF;
    END IF;
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.enable_user', p_target, p_reason, p_request_id, p_ip, p_ua, v_err);
    END IF;
    UPDATE cifrai.users u SET disabled_at = NULL, updated_at = now() WHERE u.id = p_target;
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.enable_user', p_target, p_reason, p_request_id, p_ip, p_ua, 'ok', '{}'::jsonb);
    RETURN pg_catalog.jsonb_build_object('ok', true);
END
$$;

-- Limpar progresso (ADR-0007, decisao 6): move os eventos para progress_events_archive, apaga as projecoes, zera o estado,
-- sobe progress_epoch/state_version, grava progress_resets. Trava user_progress_state FOR UPDATE (o mesmo lock do sync).
-- guest_claims, sync_devices e daily_goal_xp (configuracao, nao progresso) ficam.
CREATE FUNCTION bo_reset_progress(p_admin_id uuid, p_session_id uuid, p_target uuid, p_reason text,
                                  p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err    text;
    v_xp     integer;
    v_events integer;
    v_reset  bigint;
    v_epoch  integer;
BEGIN
    v_err := cifrai.int_guard(p_admin_id, p_session_id, p_reason, p_target);
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.reset_progress', p_target, p_reason, p_request_id, p_ip, p_ua, v_err);
    END IF;

    INSERT INTO cifrai.user_progress_state (user_id) VALUES (p_target) ON CONFLICT (user_id) DO NOTHING;
    SELECT s.xp_total INTO v_xp FROM cifrai.user_progress_state s WHERE s.user_id = p_target FOR UPDATE;
    SELECT count(*)::integer INTO v_events FROM cifrai.progress_events e WHERE e.user_id = p_target;

    INSERT INTO cifrai.progress_resets (user_id, source, event_count, xp_before)
    VALUES (p_target, 'admin', v_events, v_xp)
    RETURNING id INTO v_reset;

    INSERT INTO cifrai.progress_events_archive
        (id, user_id, reset_id, device_id, client_seq, event_type, schema_version, content_version, subject_key, payload,
         payload_hash, client_ts, effective_ts, received_at, client_tz, local_date, late, guest_id, server_seq, orphaned_by_reset)
    SELECT e.id, e.user_id, v_reset, e.device_id, e.client_seq, e.event_type, e.schema_version, e.content_version,
           e.subject_key, e.payload, e.payload_hash, e.client_ts, e.effective_ts, e.received_at, e.client_tz,
           e.local_date, e.late, e.guest_id, e.server_seq, false
      FROM cifrai.progress_events e
     WHERE e.user_id = p_target;
    DELETE FROM cifrai.progress_events e WHERE e.user_id = p_target;
    DELETE FROM cifrai.daily_activity d WHERE d.user_id = p_target;
    DELETE FROM cifrai.lesson_progress l WHERE l.user_id = p_target;
    DELETE FROM cifrai.review_cards c WHERE c.user_id = p_target;

    UPDATE cifrai.user_progress_state s
       SET xp_total = 0, streak_current = 0, streak_best = 0, streak_last_date = NULL,
           state_version = s.state_version + 1, progress_epoch = s.progress_epoch + 1,
           rebuild_pending = false, updated_at = now()
     WHERE s.user_id = p_target
    RETURNING s.progress_epoch INTO v_epoch;

    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.reset_progress', p_target, p_reason, p_request_id, p_ip, p_ua, 'ok',
        pg_catalog.jsonb_build_object('reset_id', v_reset, 'event_count', v_events, 'xp_before', v_xp, 'progress_epoch', v_epoch));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reset_id', v_reset, 'event_count', v_events,
                                         'xp_before', v_xp, 'progress_epoch', v_epoch);
END
$$;

-- Desfazer (<= 30 dias, so se nao desfeito nem purgado): devolve os eventos arquivados (nao orfaos) a progress_events com o
-- server_seq original, marca undone_at, sobe progress_epoch/state_version e liga rebuild_pending. NAO reprojeta: o replay e da
-- F1-26.3 (rebuildUserProjections), que deve limpar rebuild_pending. Os orfaos (orphaned_by_reset) ficam no arquivo, ligados ao
-- reset desfeito, para a conciliacao da F1-26.3; a purga os apaga 30 dias depois do desfazer.
CREATE FUNCTION bo_undo_progress_reset(p_admin_id uuid, p_session_id uuid, p_reset_id bigint, p_reason text,
                                       p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_user      uuid;
    v_err       text;
    v_undone    timestamptz;
    v_purged    timestamptz;
    v_reset_at  timestamptz;
    v_restored  integer;
    v_orphans   integer;
    v_epoch     integer;
BEGIN
    SELECT r.user_id INTO v_user FROM cifrai.progress_resets r WHERE r.id = p_reset_id;
    v_err := cifrai.int_guard(p_admin_id, p_session_id, p_reason, v_user);
    IF v_err IS NULL AND v_user IS NULL THEN
        v_err := 'RESET_NOT_FOUND';
    END IF;
    IF v_err IS NULL THEN
        PERFORM 1 FROM cifrai.user_progress_state s WHERE s.user_id = v_user FOR UPDATE;
        SELECT r.undone_at, r.purged_at, r.reset_at INTO v_undone, v_purged, v_reset_at
          FROM cifrai.progress_resets r WHERE r.id = p_reset_id FOR UPDATE;
        IF v_undone IS NOT NULL THEN
            v_err := 'ALREADY_UNDONE';
        ELSIF v_purged IS NOT NULL THEN
            v_err := 'RESET_PURGED';
        ELSIF v_reset_at < now() - INTERVAL '30 days' THEN
            v_err := 'UNDO_WINDOW_EXPIRED';
        END IF;
    END IF;
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.undo_progress_reset', v_user, p_reason, p_request_id, p_ip, p_ua, v_err);
    END IF;

    WITH moved AS (
        DELETE FROM cifrai.progress_events_archive a
         WHERE a.reset_id = p_reset_id AND NOT a.orphaned_by_reset
        RETURNING a.id, a.user_id, a.device_id, a.client_seq, a.event_type, a.schema_version, a.content_version,
                  a.subject_key, a.payload, a.payload_hash, a.client_ts, a.effective_ts, a.received_at, a.client_tz,
                  a.local_date, a.late, a.guest_id, a.server_seq
    ), ins AS (
        INSERT INTO cifrai.progress_events
            (id, user_id, device_id, client_seq, event_type, schema_version, content_version, subject_key, payload,
             payload_hash, client_ts, effective_ts, received_at, client_tz, local_date, late, guest_id, server_seq)
        OVERRIDING SYSTEM VALUE
        SELECT m.id, m.user_id, m.device_id, m.client_seq, m.event_type, m.schema_version, m.content_version,
               m.subject_key, m.payload, m.payload_hash, m.client_ts, m.effective_ts, m.received_at, m.client_tz,
               m.local_date, m.late, m.guest_id, m.server_seq
          FROM moved m
        RETURNING 1
    )
    SELECT count(*)::integer INTO v_restored FROM ins;
    SELECT count(*)::integer INTO v_orphans
      FROM cifrai.progress_events_archive a WHERE a.reset_id = p_reset_id AND a.orphaned_by_reset;

    UPDATE cifrai.progress_resets r SET undone_at = now() WHERE r.id = p_reset_id;
    UPDATE cifrai.user_progress_state s
       SET state_version = s.state_version + 1, progress_epoch = s.progress_epoch + 1,
           rebuild_pending = true, updated_at = now()
     WHERE s.user_id = v_user
    RETURNING s.progress_epoch INTO v_epoch;

    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.undo_progress_reset', v_user, p_reason, p_request_id, p_ip, p_ua, 'ok',
        pg_catalog.jsonb_build_object('reset_id', p_reset_id, 'restored_events', v_restored,
                                      'orphan_events', v_orphans, 'progress_epoch', v_epoch));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reset_id', p_reset_id, 'restored_events', v_restored,
                                         'orphan_events', v_orphans, 'progress_epoch', v_epoch, 'rebuild_pending', true);
END
$$;

-- Agenda a exclusao: janela de 7 dias (ou imediata, scheduled_for = now()), conta desativada, sessoes revogadas.
-- A execucao e de bo_execute_deletion (agendador/CLI).
CREATE FUNCTION bo_schedule_deletion(p_admin_id uuid, p_session_id uuid, p_target uuid, p_reason text,
                                     p_request_id text, p_ip inet, p_ua text, p_immediate boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err       text;
    v_scheduled timestamptz;
    v_when      timestamptz;
    v_n         integer;
BEGIN
    v_err := cifrai.int_guard(p_admin_id, p_session_id, p_reason, p_target);
    IF v_err IS NULL THEN
        SELECT u.deletion_scheduled_for INTO v_scheduled FROM cifrai.users u WHERE u.id = p_target;
        IF v_scheduled IS NOT NULL THEN
            v_err := 'ALREADY_SCHEDULED';
        END IF;
    END IF;
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.schedule_deletion', p_target, p_reason, p_request_id, p_ip, p_ua, v_err);
    END IF;
    v_when := CASE WHEN COALESCE(p_immediate, false) THEN now() ELSE now() + INTERVAL '7 days' END;
    UPDATE cifrai.users u
       SET disabled_at = COALESCE(u.disabled_at, now()), deletion_scheduled_for = v_when,
           deletion_requested_at = now(), deletion_source = 'admin', updated_at = now()
     WHERE u.id = p_target;
    v_n := cifrai.int_revoke_user_sessions(p_target);
    INSERT INTO cifrai.user_auth_events (user_id, event_type) VALUES (p_target, 'deletion_requested');
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.schedule_deletion', p_target, p_reason, p_request_id, p_ip, p_ua, 'ok',
        pg_catalog.jsonb_build_object('immediate', COALESCE(p_immediate, false), 'scheduled_for', v_when, 'revoked', v_n));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'scheduled_for', v_when, 'revoked', v_n);
END
$$;

CREATE FUNCTION bo_cancel_deletion(p_admin_id uuid, p_session_id uuid, p_target uuid, p_reason text,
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
           disabled_at = NULL, updated_at = now()
     WHERE u.id = p_target;
    INSERT INTO cifrai.user_auth_events (user_id, event_type) VALUES (p_target, 'deletion_cancelled');
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.cancel_deletion', p_target, p_reason, p_request_id, p_ip, p_ua, 'ok', '{}'::jsonb);
    RETURN pg_catalog.jsonb_build_object('ok', true);
END
$$;

-- Leitura de detalhe (prestacao de contas LGPD): exige sessao valida (sem step-up), grava auditoria. p_scope: 'user_detail',
-- 'auth_events', 'sync_batches', 'sessions' ou 'progress_resets'.
CREATE FUNCTION bo_record_read(p_admin_id uuid, p_session_id uuid, p_target uuid, p_scope text,
                               p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err text;
BEGIN
    v_err := cifrai.int_actor_error(p_admin_id, p_session_id, false);
    IF v_err IS NULL AND p_scope NOT IN ('user_detail', 'auth_events', 'sync_batches', 'sessions', 'progress_resets') THEN
        v_err := 'SCOPE_INVALID';
    END IF;
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.read', p_target, NULL, p_request_id, p_ip, p_ua, v_err);
    END IF;
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.read', p_target, NULL, p_request_id, p_ip, p_ua, 'ok',
                                   pg_catalog.jsonb_build_object('scope', p_scope));
    RETURN pg_catalog.jsonb_build_object('ok', true);
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 4. Rotinas do sistema (agendador/CLI, sem sessao humana): cifrai_backoffice
-- ---------------------------------------------------------------------------------------------------------------------
-- Executa UMA exclusao vencida. O HMAC-SHA256(user_id, segredo rotacionavel) e calculado pelo processo admin (o segredo nunca
-- entra no banco); aqui so se confere o tamanho. Mesma transacao: ledger, anonimizacao de ip/ua dos logs, expurgo do payload
-- bruto da auditoria do alvo, DELETE FROM users (cascata) e a linha de auditoria (so contagens, sem dado pessoal).
CREATE FUNCTION bo_execute_deletion(p_user_id uuid, p_user_hmac bytea, p_hmac_key_version smallint, p_request_id text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_scheduled  timestamptz;
    v_requested  timestamptz;
    v_source     text;
    v_events     integer;
    v_auth       integer;
    v_batches    integer;
    v_expunged   integer;
BEGIN
    IF p_user_hmac IS NULL OR octet_length(p_user_hmac) <> 32 OR p_hmac_key_version IS NULL OR p_hmac_key_version < 1 THEN
        RAISE EXCEPTION 'HMAC de exclusao invalido' USING ERRCODE = 'CA301';
    END IF;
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
    VALUES (p_user_hmac, p_hmac_key_version, v_requested, v_scheduled, v_source)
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
                                      'sync_batches_anonymized', v_batches, 'audit_rows_expunged', v_expunged));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'progress_events', v_events, 'auth_events_anonymized', v_auth,
                                         'sync_batches_anonymized', v_batches, 'audit_rows_expunged', v_expunged);
END
$$;

-- Retencao (ADR-0007, decisao 5 e F5-06, prazos ainda sujeitos a validacao juridica): eventos de auth 90 dias (apaga);
-- sync_batches 90 dias (anonimiza ip/ua) e 365 dias (apaga); arquivo de reset 30 dias (apos o reset, ou apos o desfazer, para
-- dar tempo da conciliacao dos orfaos; marca purged_at); sessoes de admin expiradas ha mais de 30 dias. Prazos fixos no codigo
-- de proposito: o chamador nao encurta retencao de evidencia. admin_audit_log NAO e purgada (append-only; ver ADR).
CREATE FUNCTION bo_purge_expired_logs(p_request_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_auth     integer;
    v_anon     integer;
    v_batches  integer;
    v_archived integer;
    v_resets   integer;
    v_sessions integer;
BEGIN
    DELETE FROM cifrai.user_auth_events e WHERE e.occurred_at < now() - INTERVAL '90 days';
    GET DIAGNOSTICS v_auth = ROW_COUNT;
    UPDATE cifrai.sync_batches b SET ip = NULL, user_agent = NULL
     WHERE b.received_at < now() - INTERVAL '90 days' AND (b.ip IS NOT NULL OR b.user_agent IS NOT NULL);
    GET DIAGNOSTICS v_anon = ROW_COUNT;
    DELETE FROM cifrai.sync_batches b WHERE b.received_at < now() - INTERVAL '365 days';
    GET DIAGNOSTICS v_batches = ROW_COUNT;

    -- Resets vencidos: o mesmo predicado nos dois comandos (purged_at ainda NULL entre eles, mesma transacao).
    WITH del AS (
        DELETE FROM cifrai.progress_events_archive a
         USING cifrai.progress_resets r
         WHERE a.reset_id = r.id AND r.purged_at IS NULL
           AND ((r.undone_at IS NULL AND r.reset_at < now() - INTERVAL '30 days')
             OR (r.undone_at IS NOT NULL AND r.undone_at < now() - INTERVAL '30 days'))
        RETURNING 1
    )
    SELECT count(*)::integer INTO v_archived FROM del;
    UPDATE cifrai.progress_resets r SET purged_at = now()
     WHERE r.purged_at IS NULL
       AND ((r.undone_at IS NULL AND r.reset_at < now() - INTERVAL '30 days')
         OR (r.undone_at IS NOT NULL AND r.undone_at < now() - INTERVAL '30 days'));
    GET DIAGNOSTICS v_resets = ROW_COUNT;

    DELETE FROM cifrai.admin_sessions s WHERE s.absolute_expires_at < now() - INTERVAL '30 days';
    GET DIAGNOSTICS v_sessions = ROW_COUNT;

    PERFORM cifrai.int_audit_write(NULL, 'system.purge_expired_logs', NULL, NULL, p_request_id, NULL, NULL, 'ok',
        pg_catalog.jsonb_build_object('auth_events_deleted', v_auth, 'sync_batches_anonymized', v_anon,
            'sync_batches_deleted', v_batches, 'archived_events_deleted', v_archived, 'resets_purged', v_resets,
            'admin_sessions_deleted', v_sessions));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'auth_events_deleted', v_auth, 'sync_batches_anonymized', v_anon,
        'sync_batches_deleted', v_batches, 'archived_events_deleted', v_archived, 'resets_purged', v_resets,
        'admin_sessions_deleted', v_sessions);
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 5. Login do admin (cifrai_backoffice; sem GRANT em admin_accounts/admin_sessions). O banco NAO verifica senha nem TOTP
--    (a chave fica no processo admin); ele guarda os estados que o processo nao pode fraudar sozinho: anti-replay do passo TOTP,
--    sessao (tempos fixos aqui: ociosa 15 min, absoluta 8 h) e auditoria.
-- ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION bo_login_lookup(p_email text)
RETURNS TABLE (admin_id uuid, password_hash varchar, admin_role varchar, totp_secret_enc bytea, totp_last_step bigint,
               recovery_code_hashes text[], is_activated boolean, is_disabled boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT a.id, a.password_hash, a.role, a.totp_secret_enc, a.totp_last_step, a.recovery_code_hashes,
           (a.activated_at IS NOT NULL), (a.disabled_at IS NOT NULL)
      FROM cifrai.admin_accounts a
     WHERE a.email = pg_catalog.lower(p_email)
$$;

-- Desfechos: bad_password, bad_totp, locked, unknown_admin (nunca o e-mail digitado). Resultado da auditoria: denied.
CREATE FUNCTION bo_login_record_attempt(p_admin_id uuid, p_outcome text, p_request_id text, p_ip inet, p_ua text) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF p_outcome IS NULL OR p_outcome NOT IN ('bad_password', 'bad_totp', 'locked', 'unknown_admin') THEN
        RAISE EXCEPTION 'desfecho de login invalido' USING ERRCODE = 'CA110';
    END IF;
    RETURN cifrai.int_audit_write(p_admin_id, 'admin.login_failed', NULL, NULL, p_request_id, p_ip, p_ua, 'denied',
                                  pg_catalog.jsonb_build_object('outcome', p_outcome));
END
$$;

-- Anti-replay do TOTP: aceita o passo so se for maior que o ultimo aceito e plausivel (+-1 passo de 30 s do relogio do banco;
-- um passo gigante travaria os codigos futuros da conta). Retorna false = replay/implausivel.
CREATE FUNCTION bo_totp_accept_step(p_admin_id uuid, p_step bigint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_now_step bigint;
    v_n        integer;
BEGIN
    v_now_step := pg_catalog.floor(extract(epoch FROM pg_catalog.clock_timestamp()) / 30)::bigint;
    IF p_step IS NULL OR p_step < v_now_step - 1 OR p_step > v_now_step + 1 THEN
        RETURN false;
    END IF;
    UPDATE cifrai.admin_accounts a SET totp_last_step = p_step, updated_at = now()
     WHERE a.id = p_admin_id AND a.activated_at IS NOT NULL AND a.disabled_at IS NULL
       AND (a.totp_last_step IS NULL OR a.totp_last_step < p_step);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n = 1;
END
$$;

-- Codigo de recuperacao de uso unico: remove o hash informado (a comparacao argon2 e do processo admin). false = nao havia.
CREATE FUNCTION bo_recovery_code_consume(p_admin_id uuid, p_code_hash text, p_request_id text, p_ip inet, p_ua text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_n integer;
BEGIN
    UPDATE cifrai.admin_accounts a
       SET recovery_code_hashes = pg_catalog.array_remove(a.recovery_code_hashes, p_code_hash), updated_at = now()
     WHERE a.id = p_admin_id AND a.activated_at IS NOT NULL AND a.disabled_at IS NULL
       AND p_code_hash = ANY (a.recovery_code_hashes);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n = 1 THEN
        PERFORM cifrai.int_audit_write(p_admin_id, 'admin.recovery_code_used', NULL, NULL, p_request_id, p_ip, p_ua, 'ok', '{}'::jsonb);
    END IF;
    RETURN v_n = 1;
END
$$;

-- Cria a sessao depois que o processo verificou senha + TOTP. Conta inativa/desativada: denied.
CREATE FUNCTION bo_session_create(p_admin_id uuid, p_session_id uuid, p_token_hash bytea,
                                  p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_idle     timestamptz := now() + INTERVAL '15 minutes';
    v_absolute timestamptz := now() + INTERVAL '8 hours';
BEGIN
    PERFORM 1 FROM cifrai.admin_accounts a
     WHERE a.id = p_admin_id AND a.activated_at IS NOT NULL AND a.disabled_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.login', NULL, NULL, p_request_id, p_ip, p_ua, 'ADMIN_INACTIVE');
    END IF;
    INSERT INTO cifrai.admin_sessions (id, admin_id, token_hash, expires_at, absolute_expires_at, ip, user_agent)
    VALUES (p_session_id, p_admin_id, p_token_hash, v_idle, v_absolute, p_ip, LEFT(p_ua, 200));
    UPDATE cifrai.admin_accounts a SET last_login_at = now(), updated_at = now() WHERE a.id = p_admin_id;
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.login', NULL, NULL, p_request_id, p_ip, p_ua, 'ok', '{}'::jsonb);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'session_id', p_session_id,
                                         'expires_at', v_idle, 'absolute_expires_at', v_absolute);
END
$$;

-- Valida pelo hash do token (o processo calcula o HMAC com ADMIN_SESSION_SECRET) e renova a janela ociosa. 0 linhas = invalida.
CREATE FUNCTION bo_session_validate(p_token_hash bytea)
RETURNS TABLE (session_id uuid, admin_id uuid, admin_role varchar, stepup_at timestamptz,
               idle_expires_at timestamptz, absolute_expires_at timestamptz)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    UPDATE cifrai.admin_sessions se
       SET last_seen_at = now(),
           expires_at = LEAST(now() + INTERVAL '15 minutes', se.absolute_expires_at)
      FROM cifrai.admin_accounts a
     WHERE se.token_hash = p_token_hash
       AND a.id = se.admin_id
       AND se.revoked_at IS NULL
       AND se.expires_at > now()
       AND se.absolute_expires_at > now()
       AND a.activated_at IS NOT NULL
       AND a.disabled_at IS NULL
    RETURNING se.id, se.admin_id, a.role, se.stepup_at, se.expires_at, se.absolute_expires_at
$$;

CREATE FUNCTION bo_session_revoke(p_admin_id uuid, p_session_id uuid, p_request_id text, p_ip inet, p_ua text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_n integer;
BEGIN
    UPDATE cifrai.admin_sessions se SET revoked_at = now()
     WHERE se.id = p_session_id AND se.admin_id = p_admin_id AND se.revoked_at IS NULL;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n = 1 THEN
        PERFORM cifrai.int_audit_write(p_admin_id, 'admin.logout', NULL, NULL, p_request_id, p_ip, p_ua, 'ok', '{}'::jsonb);
    END IF;
    RETURN v_n = 1;
END
$$;

-- Step-up: o processo verificou um TOTP novo; aqui o passo passa pelo anti-replay (mesma regra de bo_totp_accept_step) e so
-- entao stepup_at = now(). As acoes destrutivas exigem stepup_at <= 5 min.
CREATE FUNCTION bo_session_stepup(p_admin_id uuid, p_session_id uuid, p_totp_step bigint,
                                  p_request_id text, p_ip inet, p_ua text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_err text;
BEGIN
    v_err := cifrai.int_actor_error(p_admin_id, p_session_id, false);
    IF v_err IS NULL AND NOT cifrai.bo_totp_accept_step(p_admin_id, p_totp_step) THEN
        v_err := 'TOTP_REJECTED';
    END IF;
    IF v_err IS NOT NULL THEN
        RETURN cifrai.int_deny(p_admin_id, 'admin.stepup', NULL, NULL, p_request_id, p_ip, p_ua, v_err);
    END IF;
    UPDATE cifrai.admin_sessions se SET stepup_at = now() WHERE se.id = p_session_id;
    PERFORM cifrai.int_audit_write(p_admin_id, 'admin.stepup', NULL, NULL, p_request_id, p_ip, p_ua, 'ok', '{}'::jsonb);
    RETURN pg_catalog.jsonb_build_object('ok', true);
END
$$;

-- Bootstrap pelo CLI (nenhuma rota HTTP cria admin): cria a conta INATIVA e a ativa depois de o CLI confirmar um TOTP.
CREATE FUNCTION bo_account_create(p_email text, p_password_hash text, p_request_id text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id uuid;
BEGIN
    INSERT INTO cifrai.admin_accounts (email, password_hash)
    VALUES (pg_catalog.lower(p_email), p_password_hash)
    RETURNING id INTO v_id;
    PERFORM cifrai.int_audit_write(v_id, 'admin.account_create', NULL, NULL, p_request_id, NULL, NULL, 'ok', '{}'::jsonb);
    RETURN v_id;
END
$$;

CREATE FUNCTION bo_account_activate(p_admin_id uuid, p_totp_secret_enc bytea, p_recovery_code_hashes text[],
                                    p_request_id text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_n integer;
BEGIN
    UPDATE cifrai.admin_accounts a
       SET totp_secret_enc = p_totp_secret_enc, recovery_code_hashes = COALESCE(p_recovery_code_hashes, '{}'),
           activated_at = now(), updated_at = now()
     WHERE a.id = p_admin_id AND a.activated_at IS NULL AND a.disabled_at IS NULL;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n = 1 THEN
        PERFORM cifrai.int_audit_write(p_admin_id, 'admin.account_activate', NULL, NULL, p_request_id, NULL, NULL, 'ok', '{}'::jsonb);
    END IF;
    RETURN v_n = 1;
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 6. Funcoes do sync (cifrai_app): eventos orfaos e checagem do reset, sem GRANT nas tabelas de arquivo/reset.
--    Contrato para a F1-26.3 (protocolo de sync):
--      1. sync_get_reset_state(user): progress_epoch, reset_cutoff (reset_at do reset mais recente NAO desfeito, ou NULL) e
--         rebuild_pending. Evento com effective_ts < reset_cutoff => rejected PROGRESS_RESET. rebuild_pending => reconstruir
--         por replay antes de aceitar eventos.
--      2. sync_archived_event_ids(user, ids): ids ja arquivados por reset => rejected PROGRESS_RESET.
--      3. sync_archive_orphan_events(...): guarda os eventos recusados por PROGRESS_RESET com orphaned_by_reset = true (o
--         cliente so limpa a fila depois da confirmacao do servidor). Retorna quantos foram gravados (0 = sem reset ativo,
--         ou duplicados). Reset ja desfeito ou purgado nao recebe orfaos.
--    O user_id vem do chamador (a API ja autenticou a sessao); a funcao nao le nada alem do que o chamador informou.
-- ---------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION sync_get_reset_state(p_user_id uuid)
RETURNS TABLE (progress_epoch integer, reset_cutoff timestamptz, rebuild_pending boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT COALESCE(s.progress_epoch, 0),
           (SELECT max(r.reset_at) FROM cifrai.progress_resets r WHERE r.user_id = p_user_id AND r.undone_at IS NULL),
           COALESCE(s.rebuild_pending, false)
      FROM (SELECT 1) one
      LEFT JOIN cifrai.user_progress_state s ON s.user_id = p_user_id
$$;

CREATE FUNCTION sync_archived_event_ids(p_user_id uuid, p_ids uuid[]) RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT a.id FROM cifrai.progress_events_archive a WHERE a.user_id = p_user_id AND a.id = ANY (p_ids)
$$;

CREATE FUNCTION sync_archive_orphan_events(
    p_user_id uuid, p_ids uuid[], p_device_ids uuid[], p_client_seqs bigint[], p_event_types text[],
    p_schema_versions integer[], p_content_versions text[], p_subject_keys text[], p_payloads text[],
    p_payload_hashes bytea[], p_client_tss timestamptz[], p_effective_tss timestamptz[], p_client_tzs text[],
    p_local_dates date[], p_lates boolean[], p_guest_ids uuid[]) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_reset bigint;
    v_n     integer;
    v_len   integer := COALESCE(cardinality(p_ids), 0);
BEGIN
    IF v_len > 1000 THEN
        RAISE EXCEPTION 'lote de orfaos grande demais' USING ERRCODE = 'CA202';
    END IF;
    IF v_len = 0 THEN
        RETURN 0;
    END IF;
    IF cardinality(p_device_ids) <> v_len OR cardinality(p_client_seqs) <> v_len OR cardinality(p_event_types) <> v_len
       OR cardinality(p_schema_versions) <> v_len OR cardinality(p_content_versions) <> v_len
       OR cardinality(p_subject_keys) <> v_len OR cardinality(p_payloads) <> v_len
       OR cardinality(p_payload_hashes) <> v_len OR cardinality(p_client_tss) <> v_len
       OR cardinality(p_effective_tss) <> v_len OR cardinality(p_client_tzs) <> v_len
       OR cardinality(p_local_dates) <> v_len OR cardinality(p_lates) <> v_len OR cardinality(p_guest_ids) <> v_len THEN
        RAISE EXCEPTION 'arrays de orfaos com tamanhos diferentes' USING ERRCODE = 'CA201';
    END IF;
    SELECT r.id INTO v_reset
      FROM cifrai.progress_resets r
     WHERE r.user_id = p_user_id AND r.undone_at IS NULL AND r.purged_at IS NULL
     ORDER BY r.reset_at DESC, r.id DESC
     LIMIT 1;
    IF NOT FOUND THEN
        RETURN 0;
    END IF;
    INSERT INTO cifrai.progress_events_archive
        (id, user_id, reset_id, device_id, client_seq, event_type, schema_version, content_version, subject_key, payload,
         payload_hash, client_ts, effective_ts, received_at, client_tz, local_date, late, guest_id, server_seq, orphaned_by_reset)
    SELECT u.id, p_user_id, v_reset, u.device_id, u.client_seq, u.event_type, u.schema_version, u.content_version,
           u.subject_key, u.payload, u.payload_hash, u.client_ts, u.effective_ts, now(), u.client_tz, u.local_date,
           COALESCE(u.late, false), u.guest_id, NULL, true
      FROM unnest(p_ids, p_device_ids, p_client_seqs, p_event_types, p_schema_versions, p_content_versions, p_subject_keys,
                  p_payloads, p_payload_hashes, p_client_tss, p_effective_tss, p_client_tzs, p_local_dates, p_lates, p_guest_ids)
           AS u(id, device_id, client_seq, event_type, schema_version, content_version, subject_key, payload, payload_hash,
                client_ts, effective_ts, client_tz, local_date, late, guest_id)
    ON CONFLICT (id) DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    RETURN v_n;
END
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- 7. ACL: o CREATE FUNCTION concede EXECUTE a PUBLIC por padrao. Fechar tudo e conceder so ao papel certo.
--    (Loop sobre pg_proc so para montar GRANT/REVOKE desta migracao; nenhuma funcao do projeto usa SQL dinamico.)
-- ---------------------------------------------------------------------------------------------------------------------
DO $$
DECLARE
    f record;
BEGIN
    FOR f IN
        SELECT p.oid::pg_catalog.regprocedure AS sig, p.proname
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'cifrai'
           AND (p.proname LIKE 'bo\_%' OR p.proname LIKE 'sync\_%' OR p.proname LIKE 'int\_%')
    LOOP
        EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.sig);
        IF f.proname LIKE 'sync\_%' THEN
            EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO cifrai_app', f.sig);
        ELSIF f.proname LIKE 'bo\_%' AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice') THEN
            EXECUTE pg_catalog.format('GRANT EXECUTE ON FUNCTION %s TO cifrai_backoffice', f.sig);
        END IF;
    END LOOP;
END
$$;
