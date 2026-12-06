CREATE TABLE app_settings (
    setting_key text        NOT NULL,
    setting_val text        NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT pk_app_settings PRIMARY KEY (setting_key),
    CONSTRAINT ck_app_settings_key CHECK (setting_key <> '' AND char_length(setting_key) <= 100),
    CONSTRAINT ck_app_settings_json CHECK (setting_val IS JSON)
);
