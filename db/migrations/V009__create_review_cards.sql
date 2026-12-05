-- easiness e numeric(4,2): o pg devolve string (OID 1700); a API deve converter com parseFloat.
CREATE TABLE review_cards (
    user_id          uuid         NOT NULL,
    card_id          varchar(64)  NOT NULL,
    easiness         numeric(4,2) NOT NULL,
    interval_days    integer      NOT NULL,
    repetitions      integer      NOT NULL,
    due_at           timestamptz  NOT NULL,
    last_reviewed_at timestamptz,
    CONSTRAINT pk_review_cards PRIMARY KEY (user_id, card_id),
    CONSTRAINT fk_review_cards_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT ck_review_cards_card_not_empty CHECK (card_id <> '')
);
CREATE INDEX ix_review_cards_user_due ON review_cards (user_id, due_at);
