CREATE TABLE daily_activity (
    user_id           uuid    NOT NULL,
    local_date        date    NOT NULL,
    xp                integer NOT NULL DEFAULT 0,
    lessons_completed integer NOT NULL DEFAULT 0,
    goal_xp           integer NOT NULL DEFAULT 0,
    goal_met          boolean NOT NULL DEFAULT false,
    counts_for_streak boolean NOT NULL DEFAULT false,
    CONSTRAINT pk_daily_activity PRIMARY KEY (user_id, local_date),
    CONSTRAINT fk_daily_activity_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
);
