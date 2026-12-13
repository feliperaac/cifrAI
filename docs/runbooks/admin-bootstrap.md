# Runbook: ligar o admin e criar o primeiro administrador (ADR-0007, F1-26.6)

O admin é um plugin `/admin-api` **da mesma API**, desligado por padrão. Sem `ADMIN_ENABLED=1` não existe rota, nem pool do `cifrai_backoffice`.

## 1. Pré-requisitos
- Migrações V012+ (inclui V021) aplicadas e papéis `cifrai_backoffice` e `cifrai_backoffice_ops` criados (`docs/runbooks/papel-backoffice.md`). Os comandos de CLI desta página (`create/activate` de admin, `reset-totp`, `reapply-deletions`, `verify-audit`) usam o **ops**: `export PG_BACKOFFICE_OPS_PASSWORD=...` só no shell da VM, rode via `docker compose run --rm -e PG_BACKOFFICE_OPS_PASSWORD ... api node dist/cli/admin-ops.js ...` (nunca no `.env` do serviço `api`) e dê `unset` depois. `ADMIN_TOTP_KEY` e `DELETION_HMAC_KEY_V<n>` também só no shell, para o CLI.
- Segredos novos no `.env` (nunca no git; geradores no `.env.example`): `ADMIN_SESSION_SECRET` (≥ 32, diferente do `SESSION_SECRET`), `ADMIN_TOTP_KEY` (base64 de 32 bytes), `DELETION_HMAC_KEY` (base64, ≥ 32 bytes) e `DELETION_HMAC_KEY_VERSION`, `PG_BACKOFFICE_PASSWORD`, `ADMIN_ORIGIN` (https, origem exata).
- **Produção:** `CF_ACCESS_TEAM_DOMAIN` e `CF_ACCESS_AUD` são obrigatórios (a API recusa subir sem eles). A API valida o `Cf-Access-Jwt-Assertion` em toda rota `/admin-api`. Rota/cabeçalhos no Caddy e `globIgnores` do SW: F1-26.7.
- **Dev sem HTTPS** (http://localhost): `ADMIN_DEV_INSECURE_COOKIE=1` troca o cookie `__Host-cifrai_adm` (Secure) por `cifrai_adm_dev`; a API recusa a flag com `NODE_ENV=production`.
- `ADMIN_TOTP_KEY` perdida invalida todos os TOTP (recuperação: `reset-totp`, seção 4).

## 2. Criar o primeiro admin (shell na VM)
```
docker compose run --rm -it -e PG_BACKOFFICE_OPS_PASSWORD -e ADMIN_TOTP_KEY api node dist/cli/admin-bootstrap.js --email voce@exemplo.com   # prod (imagem com dist)
docker compose -f compose.yaml -f compose.dev.yaml run --rm -it -e PG_BACKOFFICE_OPS_PASSWORD -e ADMIN_TOTP_KEY api pnpm admin:bootstrap --email voce@exemplo.com   # dev
```
Terminal interativo obrigatório (sem `-T`). O CLI: lê a senha (≥ 14 caracteres) **sem eco**, duas vezes (nunca por argumento nem env) → mostra a chave TOTP/`otpauth://` → exige um código válido do app → só então cria e ativa a conta (segredo TOTP cifrado com `ADMIN_TOTP_KEY`) → imprime **uma vez** os 10 códigos de recuperação. Nada disso vai para log. Guarde os códigos fora do servidor.

## 3. Verificar
`GET /admin-api/health` (200) e login em `POST /admin-api/auth/login` com `{email, password, code}` (`code` = TOTP de 6 dígitos ou código de recuperação; uso único). O step-up (`POST /admin-api/auth/stepup`) exige um TOTP **novo** (o passo usado no login não serve: anti-replay).

## 4. Rotinas operacionais (F1-26.6f; migração V020)
Aplicar a V020 antes (`run --rm migrate`; backup antes em prod). Todas usam o papel `cifrai_backoffice_ops` (funções `bo_*`; após V021), nunca superusuário, e gravam auditoria. CLI único: `node dist/cli/admin-ops.js <comando>` (dev: `pnpm --filter @cifrai/api admin:ops <comando>`).

```
docker compose run --rm -it -e PG_BACKOFFICE_OPS_PASSWORD api node dist/cli/admin-ops.js verify-audit
docker compose run --rm -it -e PG_BACKOFFICE_OPS_PASSWORD -e PG_BACKOFFICE_PASSWORD -e ADMIN_TOTP_KEY api node dist/cli/admin-ops.js reset-totp --email voce@exemplo.com
docker compose run --rm -it -e PG_BACKOFFICE_OPS_PASSWORD -e PG_BACKOFFICE_PASSWORD -e DELETION_HMAC_KEY -e DELETION_HMAC_KEY_VERSION api node dist/cli/admin-ops.js reapply-deletions
```
`PG_BACKOFFICE_OPS_PASSWORD` é obrigatória em todos (erro claro se faltar; a API pública nunca a lê). `reset-totp` e `reapply-deletions` também usam `PG_BACKOFFICE_PASSWORD` (papel `cifrai_backoffice`, só para ler o lookup do admin e a lista de usuários); as funções só-CLI rodam sempre no ops. Em `reapply-deletions` a CLI envia a **chave** ao banco, que calcula o HMAC e só age se o par `user_id`/HMAC consta no ledger (M1); a chave trafega como parâmetro, então não habilite `log_statement` para o ops.
- **`verify-audit`**: confere a cadeia de hash (`chain_seq` contíguo, `prev_hash` = `row_hash` anterior, hash recalculado). Imprime `cadeia integra (N linhas)` (exit 0) ou a **primeira** quebra `chain_seq=… (BAD_GENESIS|SEQ_GAP|PREV_HASH_MISMATCH|ROW_HASH_MISMATCH)` (exit 1); não imprime hash nem conteúdo. Cada execução grava `system.audit_verify`. Rodar após restore, antes de reabrir o admin, e periodicamente.
- **`reset-totp --email`**: exige terminal interativo. Mostra um novo segredo TOTP (`otpauth` e chave) **uma vez**, exige um código válido dele (não tranca o admin para fora), então troca o segredo, zera o anti-replay, substitui os 10 códigos de recuperação (mostrados **uma vez**) e **revoga todas as sessões** do admin. Só contas ativadas e não desativadas. Auditado (`admin.totp_reset`, só contagens). Não pede a senha: quem tem shell na VM, a credencial do `cifrai_backoffice` e a `ADMIN_TOTP_KEY` já é confiável; proteja o acesso à VM.
- **`reapply-deletions`** (após restaurar backup): para cada usuário existente calcula o HMAC do id com a(s) chave(s) e pergunta ao banco quais constam no `deletion_ledger`; só essas contas são excluídas de novo (mesma rotina de anonimização/expurgo da exclusão normal; o banco recusa o que não está no ledger). Idempotente; imprime só contagens. Usa `DELETION_HMAC_KEY`/`DELETION_HMAC_KEY_VERSION` e, para ledgers de versões antigas, `DELETION_HMAC_KEY_V<n>` (ex.: `DELETION_HMAC_KEY_V1`). Sem a chave certa nada casa e nada é apagado. **Rodar sempre logo após o restore, antes de a API voltar a atender.** **Limite:** o ledger vem do próprio banco restaurado; exclusões feitas depois do instante do backup não estão nele e não podem ser reaplicadas (risco aberto, ver relatório da F1-26.6f).

## 5. Agendador in-process (F1-26.6f)
`SCHEDULER_ENABLED=1` (não exige `ADMIN_ENABLED`; em produção, vazio = ligado; usa pool próprio do papel `cifrai_scheduler` com `PG_SCHEDULER_PASSWORD`, 4 conexões: cada tarefa segura 1 do lock advisory e usa outra para a consulta; lista via `bo_list_due_deletions` e passa a chave ao banco, que calcula o HMAC). **Alerta N3:** `deletion.overdue` (error; só contagem e `oldestHours`) quando o mesmo id segue vencido há mais de 24 h, e `deletion.executor.stalled` quando a rodada falha há mais de 24 h; no máximo 1 por hora; a memória zera no restart. Monitore esses dois logs. `DELETION_EXECUTOR_EXTERNAL=1` só existe para um executor externo que **ainda não existe no repositório** e agora exige também `DELETION_EXECUTOR_EXTERNAL_ACK=executor-externo-existe-e-e-monitorado`. Chama `AccountDeletionExecutor.runDue()` a cada `SCHEDULER_DELETIONS_INTERVAL_SECONDS` (padrão 60, 5..86400; é o que executa "excluir agora" e as exclusões vencidas em até esse intervalo) e `bo_purge_expired_logs` a cada `SCHEDULER_PURGE_INTERVAL_SECONDS` (padrão 21600 = 6 h, 60..604800). Pensado para **uma réplica**; como proteção usa lock advisory de transação do Postgres (`pg_try_advisory_xact_lock`, uma chave por tarefa): se outra instância estiver rodando a tarefa, a execução é pulada (`scheduler.job.skipped_locked`). Erro numa execução vira `scheduler.job.failed` (só tarefa e SQLSTATE) e a próxima acontece no intervalo; o desligamento (SIGTERM) espera a execução em andamento. Logs: `scheduler.job.done` com contagens (`due/executed/denied/failed`, contagens da purga), nunca ids nem e-mails. A primeira execução ocorre ~5 s após subir.
- O pool do `cifrai_backoffice` passou de 2 para 3 conexões (uma fica reservada ao lock durante a tarefa).

## Limites conhecidos
- E-mail e papel do admin da sessão ficam em memória do processo (o banco não tem função de leitura por `admin_id`): reiniciar a API derruba as sessões admin (novo login).
- Rate limit e bloqueio por conta em memória (réplica única).
