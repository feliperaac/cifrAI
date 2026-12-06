-- ADR-0007 (F1-26.1), parte 1: colunas novas (todas nulas ou com DEFAULT constante: compativel com a API anterior)
-- e os logs de usuario que a API publica so INSERE (user_auth_events, sync_batches).
ALTER TABLE users ADD COLUMN disabled_at timestamptz NULL;
ALTER TABLE users ADD COLUMN deletion_scheduled_for timestamptz NULL;
-- Conta em janela de exclusao esta sempre desativada (ADR-0007, decisao 8).
ALTER TABLE users ADD CONSTRAINT ck_users_deletion_requires_disabled
    CHECK (deletion_scheduled_for IS NULL OR disabled_at IS NOT NULL);
CREATE INDEX ix_users_deletion_due ON users (deletion_scheduled_for) WHERE deletion_scheduled_for IS NOT NULL;

ALTER TABLE user_progress_state ADD COLUMN progress_epoch integer NOT NULL DEFAULT 0;
ALTER TABLE user_progress_state ADD CONSTRAINT ck_user_progress_state_epoch CHECK (progress_epoch >= 0);

-- user_id sem NOT NULL: falha de login com e-mail desconhecido grava NULL (e nunca o e-mail). A FK ON DELETE SET NULL e
-- rede de seguranca: se a conta sumir por um DELETE comum, a linha deixa de apontar para alguem (a anonimizacao de ip/ua
-- da exclusao e das funcoes da F1-26.2).
CREATE TABLE user_auth_events (
    id          bigint GENERATED ALWAYS AS IDENTITY,
    user_id     uuid,
    event_type  varchar(32) NOT NULL,
    reason      varchar(32),
    occurred_at timestamptz NOT NULL DEFAULT now(),
    ip          inet,
    user_agent  varchar(200),
    client_kind varchar(16),
    CONSTRAINT pk_user_auth_events PRIMARY KEY (id),
    CONSTRAINT fk_user_auth_events_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
    CONSTRAINT ck_user_auth_events_type CHECK (event_type IN (
        'register', 'login_ok', 'login_failed', 'google_login', 'google_signup', 'logout',
        'sessions_revoked', 'deletion_requested', 'deletion_cancelled', 'progress_reset_seen')),
    CONSTRAINT ck_user_auth_events_reason CHECK (
        reason IS NULL OR reason IN ('bad_password', 'unknown_email', 'rate_limited', 'account_disabled')),
    CONSTRAINT ck_user_auth_events_client_kind CHECK (client_kind IS NULL OR client_kind IN ('web', 'native'))
);
CREATE INDEX ix_user_auth_events_user ON user_auth_events (user_id, occurred_at);
CREATE INDEX ix_user_auth_events_occurred ON user_auth_events (occurred_at);

CREATE TABLE sync_batches (
    id          bigint GENERATED ALWAYS AS IDENTITY,
    user_id     uuid,
    device_id   uuid        NOT NULL,
    accepted    integer     NOT NULL DEFAULT 0,
    duplicate   integer     NOT NULL DEFAULT 0,
    rejected    integer     NOT NULL DEFAULT 0,
    reject_codes text       NOT NULL DEFAULT '{}',
    received_at timestamptz NOT NULL DEFAULT now(),
    ip          inet,
    user_agent  varchar(200),
    CONSTRAINT pk_sync_batches PRIMARY KEY (id),
    CONSTRAINT fk_sync_batches_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
    CONSTRAINT ck_sync_batches_counts CHECK (accepted >= 0 AND duplicate >= 0 AND rejected >= 0),
    CONSTRAINT ck_sync_batches_reject_codes CHECK (reject_codes IS JSON OBJECT),
    CONSTRAINT ck_sync_batches_reject_codes_size CHECK (char_length(reject_codes) <= 2000)
);
CREATE INDEX ix_sync_batches_user ON sync_batches (user_id, received_at);
CREATE INDEX ix_sync_batches_received ON sync_batches (received_at);

-- A API publica so INSERE nestes dois logs (os default privileges deram DML completo). Quem le e o back-office, por view
-- (V015); anonimizar/purgar e das funcoes SECURITY DEFINER (F1-26.2). INSERT ... RETURNING exigiria SELECT: nao usar.
REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON user_auth_events FROM cifrai_app;
REVOKE SELECT, UPDATE, DELETE, TRUNCATE ON sync_batches FROM cifrai_app;
