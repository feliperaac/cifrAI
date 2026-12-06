-- Contas. password_hash e NULL-able: conta so-Google nao tem senha (ck_users_login_method exige ao menos um metodo).
-- Oracle tratava '' como NULL; aqui os CHECKs <> '' preservam o "NOT NULL de fato".
CREATE TABLE users (
    id            uuid         NOT NULL DEFAULT gen_random_uuid(),
    email         varchar(254) NOT NULL,
    password_hash varchar(255),
    google_sub    text,
    display_name  varchar(80),
    birth_date    date,
    timezone      varchar(64)  NOT NULL DEFAULT 'America/Sao_Paulo',
    locale        varchar(10)  NOT NULL DEFAULT 'pt-BR',
    left_handed   boolean      NOT NULL DEFAULT false,
    created_at    timestamptz  NOT NULL DEFAULT now(),
    updated_at    timestamptz  NOT NULL DEFAULT now(),
    CONSTRAINT pk_users PRIMARY KEY (id),
    CONSTRAINT uq_users_email UNIQUE (email),
    CONSTRAINT uq_users_google_sub UNIQUE (google_sub),
    CONSTRAINT ck_users_email_lower CHECK (email = lower(email)),
    CONSTRAINT ck_users_email_not_empty CHECK (email <> ''),
    CONSTRAINT ck_users_password_hash_not_empty CHECK (password_hash <> ''),
    CONSTRAINT ck_users_google_sub_not_empty CHECK (google_sub <> ''),
    CONSTRAINT ck_users_display_name_not_empty CHECK (display_name <> ''),
    CONSTRAINT ck_users_timezone_not_empty CHECK (timezone <> ''),
    CONSTRAINT ck_users_locale_not_empty CHECK (locale <> ''),
    CONSTRAINT ck_users_birth_date_range CHECK (birth_date >= DATE '1900-01-01'),
    CONSTRAINT ck_users_login_method CHECK (password_hash IS NOT NULL OR google_sub IS NOT NULL)
);

-- O Flyway cria flyway_schema_history antes da V001, e os default privileges a expõem ao app (leitura e escrita).
-- O historico nao e dado da aplicacao: fecha o acesso (equivale ao ORA-00942 do modelo Oracle).
REVOKE ALL ON TABLE flyway_schema_history FROM cifrai_app;
