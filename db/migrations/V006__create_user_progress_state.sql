-- Linha de lock do sync (SELECT ... FOR UPDATE) e projecao de XP/streak.
CREATE TABLE user_progress_state (
    user_id          uuid        NOT NULL,
    xp_total         integer     NOT NULL DEFAULT 0,
    streak_current   integer     NOT NULL DEFAULT 0,
    streak_best      integer     NOT NULL DEFAULT 0,
    streak_last_date date,
    daily_goal_xp    integer     NOT NULL DEFAULT 0,
    rules_version    integer     NOT NULL DEFAULT 1,
    state_version    bigint      NOT NULL DEFAULT 0,
    updated_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_user_progress_state PRIMARY KEY (user_id),
    CONSTRAINT fk_user_progress_state_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
