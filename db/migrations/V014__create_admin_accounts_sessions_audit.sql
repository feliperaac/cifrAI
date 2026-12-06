-- ADR-0007 (F1-26.1), parte 3: identidade do administrador (separada de users) e trilha de auditoria imutavel.
CREATE TABLE admin_accounts (
    id                  uuid         NOT NULL DEFAULT gen_random_uuid(),
    email               varchar(254) NOT NULL,
    password_hash       varchar(255) NOT NULL,
    role                varchar(16)  NOT NULL DEFAULT 'owner',
    -- AES-256-GCM (ADMIN_TOTP_KEY): um dump do banco nao gera codigos TOTP. NULL ate a conta ser ativada pelo CLI.
    totp_secret_enc     bytea,
    totp_last_step      bigint,
    recovery_code_hashes text[]      NOT NULL DEFAULT '{}',
    activated_at        timestamptz,
    disabled_at         timestamptz,
    last_login_at       timestamptz,
    created_at          timestamptz  NOT NULL DEFAULT now(),
    updated_at          timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT pk_admin_accounts PRIMARY KEY (id),
    CONSTRAINT uq_admin_accounts_email UNIQUE (email),
    CONSTRAINT ck_admin_accounts_email_lower CHECK (email = lower(email)),
    CONSTRAINT ck_admin_accounts_email_not_empty CHECK (email <> ''),
    CONSTRAINT ck_admin_accounts_password_hash_not_empty CHECK (password_hash <> ''),
    CONSTRAINT ck_admin_accounts_role CHECK (role IN ('owner', 'viewer')),
    CONSTRAINT ck_admin_accounts_activated_has_totp CHECK (activated_at IS NULL OR totp_secret_enc IS NOT NULL)
);

CREATE TABLE admin_sessions (
    id                  uuid        NOT NULL,
    admin_id            uuid        NOT NULL,
    token_hash          bytea       NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    last_seen_at        timestamptz NOT NULL DEFAULT now(),
    expires_at          timestamptz NOT NULL,
    absolute_expires_at timestamptz NOT NULL,
    stepup_at           timestamptz,
    revoked_at          timestamptz,
    ip                  inet,
    user_agent          varchar(200),
    CONSTRAINT pk_admin_sessions PRIMARY KEY (id),
    CONSTRAINT uq_admin_sessions_token_hash UNIQUE (token_hash),
    CONSTRAINT ck_admin_sessions_token_hash_len CHECK (octet_length(token_hash) = 32),
    CONSTRAINT ck_admin_sessions_absolute CHECK (absolute_expires_at >= created_at),
    CONSTRAINT fk_admin_sessions_admin FOREIGN KEY (admin_id) REFERENCES admin_accounts (id) ON DELETE CASCADE
);
CREATE INDEX ix_admin_sessions_admin ON admin_sessions (admin_id);

-- Auditoria append-only. admin_id e target_user_id SEM FK de proposito: sobrevivem a exclusao da conta alvo (so o uuid,
-- que deixa de apontar para alguem) e falha de login de admin desconhecido grava admin_id NULL.
-- chain_seq/prev_hash/row_hash sao SEMPRE calculados pelo gatilho de insercao (o inserter nao os controla).
CREATE TABLE admin_audit_log (
    id             bigint GENERATED ALWAYS AS IDENTITY,
    chain_seq      bigint      NOT NULL,
    occurred_at    timestamptz NOT NULL DEFAULT now(),
    admin_id       uuid,
    action         varchar(64) NOT NULL,
    target_user_id uuid,
    reason         text,
    request_id     varchar(64),
    ip             inet,
    user_agent     varchar(200),
    result         varchar(8)  NOT NULL,
    details        text        NOT NULL DEFAULT '{}',
    prev_hash      bytea       NOT NULL,
    row_hash       bytea       NOT NULL,
    CONSTRAINT pk_admin_audit_log PRIMARY KEY (id),
    CONSTRAINT uq_admin_audit_log_chain_seq UNIQUE (chain_seq),
    CONSTRAINT uq_admin_audit_log_prev_hash UNIQUE (prev_hash),
    CONSTRAINT uq_admin_audit_log_row_hash UNIQUE (row_hash),
    CONSTRAINT ck_admin_audit_log_action_not_empty CHECK (action <> ''),
    CONSTRAINT ck_admin_audit_log_result CHECK (result IN ('ok', 'denied', 'error')),
    CONSTRAINT ck_admin_audit_log_reason CHECK (reason IS NULL OR (reason <> '' AND char_length(reason) <= 500)),
    CONSTRAINT ck_admin_audit_log_details CHECK (details IS JSON OBJECT),
    CONSTRAINT ck_admin_audit_log_details_size CHECK (char_length(details) <= 4000),
    CONSTRAINT ck_admin_audit_log_prev_hash_len CHECK (octet_length(prev_hash) = 32),
    CONSTRAINT ck_admin_audit_log_row_hash_len CHECK (octet_length(row_hash) = 32)
);
CREATE INDEX ix_admin_audit_log_occurred ON admin_audit_log (occurred_at);
CREATE INDEX ix_admin_audit_log_target ON admin_audit_log (target_user_id, occurred_at) WHERE target_user_id IS NOT NULL;
CREATE INDEX ix_admin_audit_log_admin ON admin_audit_log (admin_id, occurred_at) WHERE admin_id IS NOT NULL;

-- row_hash = sha256(prev_hash || utf8(jsonb canonico dos campos da linha, tempo em UTC)). Usada pelo gatilho e, depois,
-- pela verificacao (verify-audit). Nao e SECURITY DEFINER; search_path fixo, objetos qualificados.
CREATE FUNCTION admin_audit_hash(r cifrai.admin_audit_log) RETURNS bytea
LANGUAGE sql STABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT pg_catalog.sha256(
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
$$;

-- Serializa a cadeia (lock ate o fim da transacao) e preenche chain_seq/prev_hash/row_hash. Genesis = 32 bytes zero.
-- chain_seq (e nao id) define a ordem: ids de identity sao tirados antes do lock e podem sair fora de ordem.
CREATE FUNCTION admin_audit_log_chain() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    last_row cifrai.admin_audit_log%ROWTYPE;
BEGIN
    PERFORM pg_catalog.pg_advisory_xact_lock(7007001);
    SELECT l.id, l.chain_seq, l.occurred_at, l.admin_id, l.action, l.target_user_id, l.reason, l.request_id,
           l.ip, l.user_agent, l.result, l.details, l.prev_hash, l.row_hash
      INTO last_row
      FROM cifrai.admin_audit_log l
     ORDER BY l.chain_seq DESC
     LIMIT 1;
    IF FOUND THEN
        NEW.chain_seq := last_row.chain_seq + 1;
        NEW.prev_hash := last_row.row_hash;
    ELSE
        NEW.chain_seq := 1;
        NEW.prev_hash := pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex');
    END IF;
    NEW.row_hash := pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex');
    NEW.row_hash := cifrai.admin_audit_hash(NEW);
    RETURN NEW;
END
$$;

CREATE FUNCTION admin_audit_log_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'admin_audit_log e append-only (% bloqueado)', TG_OP USING ERRCODE = 'CA001';
END
$$;

REVOKE ALL ON FUNCTION admin_audit_hash(cifrai.admin_audit_log) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_audit_log_chain() FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_audit_log_immutable() FROM PUBLIC;

CREATE TRIGGER trg_admin_audit_log_chain BEFORE INSERT ON admin_audit_log
    FOR EACH ROW EXECUTE FUNCTION admin_audit_log_chain();
CREATE TRIGGER trg_admin_audit_log_no_update_delete BEFORE UPDATE OR DELETE ON admin_audit_log
    FOR EACH ROW EXECUTE FUNCTION admin_audit_log_immutable();
CREATE TRIGGER trg_admin_audit_log_no_truncate BEFORE TRUNCATE ON admin_audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION admin_audit_log_immutable();

-- Os default privileges dao DML completo ao cifrai_app: nenhuma tabela administrativa e dele.
REVOKE ALL ON TABLE admin_accounts FROM cifrai_app;
REVOKE ALL ON TABLE admin_sessions FROM cifrai_app;
REVOKE ALL ON TABLE admin_audit_log FROM cifrai_app;
REVOKE ALL ON SEQUENCE admin_audit_log_id_seq FROM cifrai_app;
