-- LGPD (acesso do titular): (1) leitura, pelo proprio usuario, do historico recente de login e de lotes de sync;
-- (2) novos tipos de atividade 'account_export' e 'profile_update' em user_auth_events.
-- cifrai_app continua SEM SELECT direto em user_auth_events/sync_batches (V012): le so por estas funcoes SECURITY DEFINER
-- (dono cifrai_mig, search_path fixo, sem SQL dinamico), que devolvem somente linhas do user_id passado (usuario existente),
-- IP apenas truncado (/24 IPv4, /48 IPv6; nunca o endereco completo), user agent resumido e no maximo 200 linhas.
-- sync_batches: sem device_id, reject_codes nem payload (so data e contagens).

-- Tipos novos: superconjunto do conjunto da V012, entao a validacao nao pode falhar. DROP ja toma ACCESS EXCLUSIVE ate o COMMIT
-- (Flyway = 1 transacao); o scan e curto (log com expurgo LGPD). Compativel com a API anterior (so amplia).
ALTER TABLE user_auth_events DROP CONSTRAINT ck_user_auth_events_type;
ALTER TABLE user_auth_events ADD CONSTRAINT ck_user_auth_events_type CHECK (event_type IN (
    'register', 'login_ok', 'login_failed', 'google_login', 'google_signup', 'logout',
    'sessions_revoked', 'deletion_requested', 'deletion_cancelled', 'progress_reset_seen',
    'account_export', 'profile_update')) NOT VALID;
ALTER TABLE user_auth_events VALIDATE CONSTRAINT ck_user_auth_events_type;

CREATE FUNCTION app_account_auth_activity(p_user_id uuid)
RETURNS TABLE (event_type varchar, reason varchar, occurred_at timestamptz, ip_truncated text, user_agent_summary text, client_kind varchar)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT a.event_type, a.reason, a.occurred_at,
           CASE WHEN a.ip IS NULL THEN NULL
                WHEN pg_catalog.family(a.ip) = 4 THEN pg_catalog.host(pg_catalog.network(pg_catalog.set_masklen(a.ip, 24))) || '/24'
                ELSE pg_catalog.host(pg_catalog.network(pg_catalog.set_masklen(a.ip, 48))) || '/48' END,
           pg_catalog.left(a.user_agent, 80),
           a.client_kind
      FROM cifrai.user_auth_events a
     WHERE p_user_id IS NOT NULL
       AND a.user_id = p_user_id
       AND EXISTS (SELECT 1 FROM cifrai.users u WHERE u.id = p_user_id)
     ORDER BY a.occurred_at DESC, a.id DESC
     LIMIT 200
$$;

CREATE FUNCTION app_account_sync_activity(p_user_id uuid)
RETURNS TABLE (received_at timestamptz, accepted integer, duplicate integer, rejected integer, ip_truncated text, user_agent_summary text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT b.received_at, b.accepted, b.duplicate, b.rejected,
           CASE WHEN b.ip IS NULL THEN NULL
                WHEN pg_catalog.family(b.ip) = 4 THEN pg_catalog.host(pg_catalog.network(pg_catalog.set_masklen(b.ip, 24))) || '/24'
                ELSE pg_catalog.host(pg_catalog.network(pg_catalog.set_masklen(b.ip, 48))) || '/48' END,
           pg_catalog.left(b.user_agent, 80)
      FROM cifrai.sync_batches b
     WHERE p_user_id IS NOT NULL
       AND b.user_id = p_user_id
       AND EXISTS (SELECT 1 FROM cifrai.users u WHERE u.id = p_user_id)
     ORDER BY b.received_at DESC, b.id DESC
     LIMIT 200
$$;

REVOKE ALL ON FUNCTION app_account_auth_activity(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app_account_sync_activity(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_account_auth_activity(uuid) TO cifrai_app;
GRANT EXECUTE ON FUNCTION app_account_sync_activity(uuid) TO cifrai_app;
