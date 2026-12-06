CREATE TABLE sessions (
    id                  uuid        NOT NULL,
    user_id             uuid        NOT NULL,
    token_hash          bytea       NOT NULL,
    client_kind         varchar(16) NOT NULL DEFAULT 'web',
    created_at          timestamptz NOT NULL DEFAULT now(),
    last_seen_at        timestamptz NOT NULL DEFAULT now(),
    expires_at          timestamptz NOT NULL,
    absolute_expires_at timestamptz NOT NULL,
    revoked_at          timestamptz,
    CONSTRAINT pk_sessions PRIMARY KEY (id),
    CONSTRAINT uq_sessions_token_hash UNIQUE (token_hash),
    CONSTRAINT ck_sessions_token_hash_len CHECK (octet_length(token_hash) = 32),
    CONSTRAINT ck_sessions_client_kind CHECK (client_kind IN ('web', 'native')),
    CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX ix_sessions_user ON sessions (user_id);
