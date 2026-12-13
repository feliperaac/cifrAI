-- F1-26.9 (N5/B5): motivo 'deletion_not_pending' em user_auth_events.reason, usado pela API quando alguem (com credencial
-- valida) tenta cancelar uma exclusao que nao esta pendente; evita gravar 'bad_password' com a senha certa.
-- Mesmos valores da V017 + o novo; nenhuma coluna alterada; nenhuma view/funcao admin_v_*/bo_* enumera os motivos (grep V016..V022).
-- Compativel com a API anterior (so amplia o conjunto aceito). Lock: o DROP ja toma ACCESS EXCLUSIVE ate o COMMIT (Flyway = 1 transacao),
-- entao NOT VALID + VALIDATE nao reduz o bloqueio aqui; o custo e um scan sequencial da tabela (log com expurgo LGPD, pequeno). O conjunto novo
-- e superconjunto do antigo, entao a validacao nao pode falhar. Se a tabela crescer muito, separar em duas migracoes (ADD ... NOT VALID; depois VALIDATE).
ALTER TABLE user_auth_events DROP CONSTRAINT ck_user_auth_events_reason;
ALTER TABLE user_auth_events ADD CONSTRAINT ck_user_auth_events_reason CHECK (
    reason IS NULL OR reason IN ('bad_password', 'unknown_email', 'rate_limited', 'account_disabled', 'pending_deletion', 'deletion_not_pending'))
    NOT VALID;
ALTER TABLE user_auth_events VALIDATE CONSTRAINT ck_user_auth_events_reason;
