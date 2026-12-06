CREATE TABLE guest_claims (
    guest_id    uuid        NOT NULL,
    user_id     uuid        NOT NULL,
    claimed_at  timestamptz NOT NULL DEFAULT now(),
    event_count integer     NOT NULL DEFAULT 0,
    CONSTRAINT pk_guest_claims PRIMARY KEY (guest_id),
    CONSTRAINT fk_guest_claims_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX ix_guest_claims_user ON guest_claims (user_id);
