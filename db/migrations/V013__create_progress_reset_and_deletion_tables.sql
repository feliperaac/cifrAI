-- ADR-0007 (F1-26.1), parte 2: reset reversivel de progresso (arquivo de eventos) e ledger de exclusoes.
-- Nenhuma destas tabelas e acessivel ao cifrai_app: o acesso do sync (eventos orfaos, checagem de id arquivado) sera
-- por funcao SECURITY DEFINER na F1-26.2/F1-26.3, nao por GRANT de tabela.
CREATE TABLE progress_resets (
    id          bigint GENERATED ALWAYS AS IDENTITY,
    user_id     uuid        NOT NULL,
    source      varchar(8)  NOT NULL DEFAULT 'admin',
    reset_at    timestamptz NOT NULL DEFAULT now(),
    event_count integer     NOT NULL DEFAULT 0,
    xp_before   integer     NOT NULL DEFAULT 0,
    undone_at   timestamptz,
    purged_at   timestamptz,
    CONSTRAINT pk_progress_resets PRIMARY KEY (id),
    CONSTRAINT fk_progress_resets_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT ck_progress_resets_source CHECK (source IN ('admin', 'self')),
    CONSTRAINT ck_progress_resets_counts CHECK (event_count >= 0 AND xp_before >= 0),
    CONSTRAINT ck_progress_resets_undone CHECK (undone_at IS NULL OR undone_at >= reset_at),
    CONSTRAINT ck_progress_resets_purged CHECK (purged_at IS NULL OR purged_at >= reset_at)
);
CREATE INDEX ix_progress_resets_user ON progress_resets (user_id, reset_at);

-- Mesmas colunas de progress_events (+ reset_id, archived_at, orphaned_by_reset). server_seq e so a copia do original
-- (nao e identity); eventos orfaos (offline, recusados por PROGRESS_RESET) nunca tiveram server_seq.
CREATE TABLE progress_events_archive (
    id                uuid        NOT NULL,
    user_id           uuid        NOT NULL,
    reset_id          bigint      NOT NULL,
    device_id         uuid        NOT NULL,
    client_seq        bigint      NOT NULL,
    event_type        varchar(64) NOT NULL,
    schema_version    integer     NOT NULL,
    content_version   varchar(32) NOT NULL,
    subject_key       varchar(64),
    payload           text        NOT NULL,
    payload_hash      bytea       NOT NULL,
    client_ts         timestamptz NOT NULL,
    effective_ts      timestamptz NOT NULL,
    received_at       timestamptz NOT NULL,
    client_tz         varchar(64) NOT NULL,
    local_date        date        NOT NULL,
    late              boolean     NOT NULL DEFAULT false,
    guest_id          uuid,
    server_seq        bigint,
    orphaned_by_reset boolean     NOT NULL DEFAULT false,
    archived_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_progress_events_archive PRIMARY KEY (id),
    CONSTRAINT fk_progress_events_archive_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT fk_progress_events_archive_reset FOREIGN KEY (reset_id) REFERENCES progress_resets (id) ON DELETE CASCADE,
    CONSTRAINT ck_progress_events_archive_payload CHECK (payload IS JSON OBJECT),
    CONSTRAINT ck_progress_events_archive_payload_size CHECK (char_length(payload) <= 4000),
    CONSTRAINT ck_progress_events_archive_hash_len CHECK (octet_length(payload_hash) = 32),
    CONSTRAINT ck_progress_events_archive_type_not_empty CHECK (event_type <> ''),
    CONSTRAINT ck_progress_events_archive_content_version_not_empty CHECK (content_version <> ''),
    CONSTRAINT ck_progress_events_archive_client_tz_not_empty CHECK (client_tz <> ''),
    CONSTRAINT ck_progress_events_archive_subject_not_empty CHECK (subject_key <> ''),
    CONSTRAINT ck_progress_events_archive_orphan_no_seq CHECK (NOT orphaned_by_reset OR server_seq IS NULL)
);
CREATE INDEX ix_progress_events_archive_user ON progress_events_archive (user_id);
CREATE INDEX ix_progress_events_archive_reset ON progress_events_archive (reset_id);
CREATE UNIQUE INDEX uq_progress_events_archive_server_seq ON progress_events_archive (server_seq)
    WHERE server_seq IS NOT NULL;

-- LGPD (ADR-0007, decisao 4): so HMAC-SHA256 do user_id com segredo rotacionavel (hmac_key_version), nunca o UUID.
-- Sem e-mail nem outro dado. O calculo do HMAC e do processo admin (segredo fora do banco).
CREATE TABLE deletion_ledger (
    id                bigint GENERATED ALWAYS AS IDENTITY,
    user_hmac         bytea       NOT NULL,
    hmac_key_version  smallint    NOT NULL DEFAULT 1,
    requested_at      timestamptz NOT NULL,
    scheduled_for     timestamptz NOT NULL,
    executed_at       timestamptz NOT NULL DEFAULT now(),
    source            varchar(8)  NOT NULL,
    CONSTRAINT pk_deletion_ledger PRIMARY KEY (id),
    CONSTRAINT uq_deletion_ledger_hmac UNIQUE (hmac_key_version, user_hmac),
    CONSTRAINT ck_deletion_ledger_hmac_len CHECK (octet_length(user_hmac) = 32),
    CONSTRAINT ck_deletion_ledger_key_version CHECK (hmac_key_version >= 1),
    CONSTRAINT ck_deletion_ledger_source CHECK (source IN ('self', 'admin'))
);

-- Os default privileges dao DML completo ao cifrai_app: fechar tudo (tabelas e sequences identity).
REVOKE ALL ON TABLE progress_resets FROM cifrai_app;
REVOKE ALL ON TABLE progress_events_archive FROM cifrai_app;
REVOKE ALL ON TABLE deletion_ledger FROM cifrai_app;
REVOKE ALL ON SEQUENCE progress_resets_id_seq FROM cifrai_app;
REVOKE ALL ON SEQUENCE deletion_ledger_id_seq FROM cifrai_app;
