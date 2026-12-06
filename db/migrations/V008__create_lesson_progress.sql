CREATE TABLE lesson_progress (
    user_id            uuid        NOT NULL,
    lesson_id          varchar(64) NOT NULL,
    completions        integer     NOT NULL DEFAULT 0,
    best_score         integer,
    first_completed_at timestamptz,
    last_completed_at  timestamptz,
    CONSTRAINT pk_lesson_progress PRIMARY KEY (user_id, lesson_id),
    CONSTRAINT fk_lesson_progress_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
    CONSTRAINT ck_lesson_progress_lesson_not_empty CHECK (lesson_id <> '')
);
