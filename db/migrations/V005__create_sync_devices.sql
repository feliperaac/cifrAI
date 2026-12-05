CREATE TABLE sync_devices (
    user_id           uuid        NOT NULL,
    device_id         uuid        NOT NULL,
    first_seen_at     timestamptz NOT NULL DEFAULT now(),
    last_sync_at      timestamptz NOT NULL DEFAULT now(),
    last_effective_ts timestamptz,
    last_client_seq   bigint,
    CONSTRAINT pk_sync_devices PRIMARY KEY (user_id, device_id),
    CONSTRAINT fk_sync_devices_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
