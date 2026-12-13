-- F1-26.4b (VL-0066): duracao e epoca do progresso por lote de sync; motivo 'pending_deletion' nos eventos de auth.
-- Aditiva e compativel com a API anterior (colunas nullable; o INSERT antigo continua valido). Linhas antigas ficam NULL.
-- Nenhuma funcao da V016 grava sync_batches.duration_ms/progress_epoch ou user_auth_events.reason: nada a recriar.

ALTER TABLE sync_batches ADD COLUMN duration_ms integer;
ALTER TABLE sync_batches ADD COLUMN progress_epoch integer;
ALTER TABLE sync_batches ADD CONSTRAINT ck_sync_batches_duration CHECK (duration_ms IS NULL OR duration_ms >= 0);
ALTER TABLE sync_batches ADD CONSTRAINT ck_sync_batches_epoch CHECK (progress_epoch IS NULL OR progress_epoch >= 0);

ALTER TABLE user_auth_events DROP CONSTRAINT ck_user_auth_events_reason;
ALTER TABLE user_auth_events ADD CONSTRAINT ck_user_auth_events_reason CHECK (
    reason IS NULL OR reason IN ('bad_password', 'unknown_email', 'rate_limited', 'account_disabled', 'pending_deletion'));

-- Colunas novas ao FINAL: CREATE OR REPLACE VIEW preserva dono, opcoes e GRANTs (backoffice SELECT; app sem acesso).
CREATE OR REPLACE VIEW admin_v_sync_batches WITH (security_barrier = true) AS
SELECT b.id, b.user_id, b.device_id, b.accepted, b.duplicate, b.rejected, b.reject_codes,
       b.received_at, b.ip, b.user_agent, b.duration_ms, b.progress_epoch
  FROM sync_batches b;
