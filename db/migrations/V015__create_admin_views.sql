-- ADR-0007 (F1-26.1), parte 4: views sanitizadas, unica leitura do cifrai_backoffice. Donas do cifrai_mig (leem as tabelas
-- com o privilegio do dono). Nunca expoem password_hash, google_sub, token_hash nem birth_date (so a faixa etaria).
-- security_barrier: filtros do chamador nao vazam linhas por funcoes com efeito colateral.
CREATE VIEW admin_v_users WITH (security_barrier = true) AS
SELECT u.id,
       u.email,
       u.display_name,
       (u.password_hash IS NOT NULL) AS has_password,
       (u.google_sub IS NOT NULL) AS has_google,
       CASE WHEN u.birth_date IS NULL THEN NULL
            WHEN u.birth_date > (now() AT TIME ZONE 'UTC')::date - INTERVAL '18 years' THEN '<18'
            ELSE '18+' END AS age_band,
       u.guardian_consent_at,
       u.timezone,
       u.created_at,
       u.disabled_at,
       u.deletion_scheduled_for,
       COALESCE(s.xp_total, 0) AS xp_total,
       COALESCE(s.streak_current, 0) AS streak_current,
       COALESCE(s.streak_best, 0) AS streak_best,
       COALESCE(s.progress_epoch, 0) AS progress_epoch,
       (SELECT max(d.local_date) FROM daily_activity d WHERE d.user_id = u.id) AS last_activity_date
  FROM users u
  LEFT JOIN user_progress_state s ON s.user_id = u.id;

CREATE VIEW admin_v_user_sessions WITH (security_barrier = true) AS
SELECT se.id, se.user_id, se.client_kind, se.created_at, se.last_seen_at, se.expires_at,
       se.absolute_expires_at, se.revoked_at
  FROM sessions se;

CREATE VIEW admin_v_auth_events WITH (security_barrier = true) AS
SELECT e.id, e.user_id, e.event_type, e.reason, e.occurred_at, e.ip, e.user_agent, e.client_kind
  FROM user_auth_events e;

CREATE VIEW admin_v_sync_batches WITH (security_barrier = true) AS
SELECT b.id, b.user_id, b.device_id, b.accepted, b.duplicate, b.rejected, b.reject_codes,
       b.received_at, b.ip, b.user_agent
  FROM sync_batches b;

CREATE VIEW admin_v_progress_resets WITH (security_barrier = true) AS
SELECT r.id, r.user_id, r.source, r.reset_at, r.event_count, r.xp_before, r.undone_at, r.purged_at
  FROM progress_resets r;

-- Agregados por dia (UTC): cadastros, usuarios ativos, XP e licoes. Sem dado pessoal.
CREATE VIEW admin_v_metrics_daily WITH (security_barrier = true) AS
SELECT d.day,
       COALESCE(n.signups, 0) AS signups,
       COALESCE(a.active_users, 0) AS active_users,
       COALESCE(a.xp, 0) AS xp,
       COALESCE(a.lessons_completed, 0) AS lessons_completed
  FROM (SELECT (u.created_at AT TIME ZONE 'UTC')::date AS day FROM users u
        UNION
        SELECT da.local_date FROM daily_activity da) d
  LEFT JOIN (SELECT (u.created_at AT TIME ZONE 'UTC')::date AS day, count(*) AS signups
               FROM users u GROUP BY 1) n ON n.day = d.day
  LEFT JOIN (SELECT da.local_date AS day, count(*) AS active_users, sum(da.xp) AS xp,
                    sum(da.lessons_completed) AS lessons_completed
               FROM daily_activity da GROUP BY 1) a ON a.day = d.day;

-- Os default privileges tratam view como tabela e deram DML ao cifrai_app: fechar.
REVOKE ALL ON admin_v_users, admin_v_user_sessions, admin_v_auth_events, admin_v_sync_batches,
              admin_v_progress_resets, admin_v_metrics_daily FROM cifrai_app;

-- Concessao so se o papel ja existe (init em volume novo, ou infra/scripts/add-backoffice-role.sh). Se o papel for criado
-- depois, o script reaplica estes GRANTs (infra/postgres/init/lib/backoffice-grants.sql).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'cifrai_backoffice') THEN
        GRANT USAGE ON SCHEMA cifrai TO cifrai_backoffice;
        GRANT SELECT ON admin_v_users, admin_v_user_sessions, admin_v_auth_events, admin_v_sync_batches,
                        admin_v_progress_resets, admin_v_metrics_daily TO cifrai_backoffice;
    END IF;
END
$$;
