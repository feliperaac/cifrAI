-- Log append-only (o app so tem SELECT/INSERT de fato na pratica: ver db/README.md).
-- guest_id e device_id sem FK de proposito (convidado nao existe no servidor; sync_devices nasce depois do 1o evento).
-- payload e text (nao jsonb): grava-se a string canonica hasheada (ADR-0002/0005).
CREATE TABLE progress_events (
    id              uuid        NOT NULL,
    user_id         uuid        NOT NULL,
    device_id       uuid        NOT NULL,
    client_seq      bigint      NOT NULL,
    event_type      varchar(64) NOT NULL,
    schema_version  integer     NOT NULL,
    content_version varchar(32) NOT NULL,
    subject_key     varchar(64),
    payload         text        NOT NULL,
    payload_hash    bytea       NOT NULL,
    client_ts       timestamptz NOT NULL,
    effective_ts    timestamptz NOT NULL,
    received_at     timestamptz NOT NULL DEFAULT now(),
    client_tz       varchar(64) NOT NULL,
    local_date      date        NOT NULL,
    late            boolean     NOT NULL DEFAULT false,
    guest_id        uuid,
    server_seq      bigint GENERATED ALWAYS AS IDENTITY,
    CONSTRAINT pk_progress_events PRIMARY KEY (id),
    CONSTRAINT fk_progress_events_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT uq_progress_events_server_seq UNIQUE (server_seq),
    CONSTRAINT ck_progress_events_payload CHECK (payload IS JSON OBJECT),
    CONSTRAINT ck_progress_events_payload_size CHECK (char_length(payload) <= 4000),
    CONSTRAINT ck_progress_events_hash_len CHECK (octet_length(payload_hash) = 32),
    CONSTRAINT ck_progress_events_type_not_empty CHECK (event_type <> ''),
    CONSTRAINT ck_progress_events_content_version_not_empty CHECK (content_version <> ''),
    CONSTRAINT ck_progress_events_client_tz_not_empty CHECK (client_tz <> ''),
    CONSTRAINT ck_progress_events_subject_not_empty CHECK (subject_key <> '')
);
CREATE INDEX ix_progress_events_user_eff ON progress_events (user_id, effective_ts);
CREATE INDEX ix_progress_events_user_subj ON progress_events (user_id, subject_key, effective_ts);
CREATE INDEX ix_progress_events_user_date ON progress_events (user_id, local_date);
-- F1-23: leitura incremental por recebimento.
CREATE INDEX ix_progress_events_user_received ON progress_events (user_id, received_at);

-- Menor privilegio preservado do modelo Oracle: o log e imutavel para a aplicacao. Os default privileges do schema
-- concedem DML completo; este REVOKE e a unica excecao. A exclusao de conta continua funcionando: o ON DELETE CASCADE
-- roda como dono da tabela (cifrai_mig), sem exigir DELETE do cifrai_app.
REVOKE UPDATE, DELETE ON progress_events FROM cifrai_app;
