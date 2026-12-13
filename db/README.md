# db - migracoes PostgreSQL (ADR-0005)

Banco: PostgreSQL 17 em container (servico `postgres` do Compose). Papeis e schema nascem em
`infra/postgres/init/01-roles.sh` (so em volume vazio): `cifrai_admin` (bootstrap), `cifrai_mig` (dono do schema `cifrai`, so Flyway)
e `cifrai_app` (DML minimo via `ALTER DEFAULT PRIVILEGES FOR ROLE cifrai_mig IN SCHEMA cifrai`).
As migracoes Oracle antigas e os scripts de DBA (`db/legacy-oracle`, `db/admin`) foram removidos na etapa 8 do ADR-0005; o historico esta no git e na tag `oracle-final` (commit 5fb4967).

## Flyway
Imagem fixa `flyway/flyway:13.12.2-alpine` (OSS). Detecta PostgreSQL 17.x sem aviso de versao nao suportada.
Conecta como `cifrai_mig`, schema `cifrai` (o `search_path` do papel); historico em `cifrai.flyway_schema_history`.
Rodar: `docker compose --profile migrate run --rm migrate [info|validate|migrate]` (padrao `migrate`; URL `jdbc:postgresql://postgres:5432/cifrai`, usuario `cifrai_mig`, senha `PG_MIG_PASSWORD`).

## Convencoes
- `V<nnn>__descricao.sql`, **consolidado por tabela** (tabela + constraints + indices no mesmo arquivo). A reescrita do zero vale
  porque nunca houve deploy com dados; a imutabilidade volta a valer estritamente a partir do primeiro deploy em prod.
- DDL e transacional no PostgreSQL: o arquivo inteiro aplica ou nada aplica. `CREATE INDEX CONCURRENTLY` exige
  `executeInTransaction=false` (so em tabela grande em prod).
- snake_case minusculo. Constraints **nomeadas** e estaveis (a API usa `err.constraint`): `pk_`, `uq_`, `fk_`, `ck_`, `ix_`.
- Tipos: `uuid` (`gen_random_uuid()`), `boolean`, `timestamptz` (UTC), `date`, `bytea` (hashes, com `CHECK (octet_length = 32)`),
  `integer`/`bigint`, `varchar(n)` (n em caracteres), `numeric(4,2)` so em `review_cards.easiness` (o `pg` devolve string).
- Oracle tratava `''` como NULL; aqui os campos obrigatorios tem `CHECK (col <> '')` (e `display_name`/`subject_key` opcionais tambem),
  para manter o mesmo contrato. A API continua normalizando no Zod.
- Sem `GRANT` nas migracoes: os default privileges dao `SELECT, INSERT, UPDATE, DELETE` (e uso de sequences). Duas excecoes, ambas `REVOKE`:
  `progress_events` (log imutavel para o app: sem UPDATE/DELETE) e `flyway_schema_history` (V001; o app nao ve o historico).
- Compativel com a versao anterior da API (expandir -> migrar -> contrair). **Prod: `infra/scripts/backup.sh` (`pg_dump -Fc`) antes de migrar.**

## Tabelas (V001..V010)
Todas as de progresso tem FK `user_id -> users(id) ON DELETE CASCADE`.

| Migracao | Tabela | PK | Observacoes |
|---|---|---|---|
| V001 | `users` | `id` uuid | `email` unico e minusculo; `password_hash` NULL-able; `google_sub` unico NULL-able; `birth_date`; `display_name`; `ck_users_login_method` exige senha ou Google |
| V002 | `app_settings` | `setting_key` | valor `text` com `IS JSON` |
| V003 | `sessions` | `id` | `token_hash` bytea(32) unico; `client_kind` in (`web`,`native`); `ix_sessions_user` |
| V004 | `progress_events` | `id` | `payload` text `IS JSON OBJECT` <= 4000; `server_seq` identity + unico; indices `user_eff`, `user_subj`, `user_date`, `user_received` (F1-23); `REVOKE UPDATE, DELETE` do app |
| V005 | `sync_devices` | `(user_id, device_id)` | |
| V006 | `user_progress_state` | `user_id` | linha de lock do sync (`FOR UPDATE`) |
| V007 | `daily_activity` | `(user_id, local_date)` | |
| V008 | `lesson_progress` | `(user_id, lesson_id)` | |
| V009 | `review_cards` | `(user_id, card_id)` | `ix_review_cards_user_due` |
| V010 | `guest_claims` | `guest_id` | `ix_guest_claims_user` (FK) |

- `progress_events.guest_id` e `device_id` nao tem FK (convidado nao existe no servidor; `sync_devices` nasce depois do 1o evento).
- `server_seq` e `GENERATED ALWAYS AS IDENTITY` + `UNIQUE`: a API nao informa; pode haver buracos; serve para ordem, nao contagem.
- Timestamps de auditoria tem `DEFAULT now()` (timestamptz e absoluto; o papel app roda com `timezone=UTC`).
- Exclusao de conta (LGPD): somente `DELETE FROM users WHERE id = $1`; o cascade roda com os direitos do dono e apaga `progress_events`
  sem o app ter `DELETE` nela (provado em `db/tests/progress-model.mjs`).

## Suite de administracao (V012..V016, ADR-0007)
- V012: `users.disabled_at`/`deletion_scheduled_for`, `user_progress_state.progress_epoch`, `user_auth_events`, `sync_batches` (app so INSERT; FK `user_id` `ON DELETE SET NULL`).
- V013: `progress_resets`, `progress_events_archive` (marca `orphaned_by_reset`), `deletion_ledger` (HMAC-SHA256 do `user_id`, nunca o UUID).
- V014: `admin_accounts`, `admin_sessions`, `admin_audit_log` (append-only: gatilhos barram UPDATE/DELETE/TRUNCATE ate para o dono; gatilho de insercao calcula `chain_seq`/`prev_hash`/`row_hash` sob `pg_advisory_xact_lock`; `admin_audit_hash(r)` recalcula).
- V015: views `admin_v_*` (sem `password_hash`, `google_sub`, `token_hash`, `birth_date`), unica leitura do `cifrai_backoffice` (papel: `docs/runbooks/papel-backoffice.md`). Excecao a "sem GRANT": `GRANT` condicional ao papel existir; `lib/backoffice-grants.sql` reaplica.
- V017: `sync_batches.duration_ms`/`progress_epoch` (nullable, CHECK >= 0; expostas ao fim de `admin_v_sync_batches`) e `pending_deletion` em `ck_user_auth_events_reason`. Privilégios inalterados.
- Todas as tabelas e views administrativas tem `REVOKE ALL FROM cifrai_app` (default privileges tratam view como tabela). Teste: `db/tests/admin-privileges.mjs`.

## Funcoes SECURITY DEFINER (V016, F1-26.2)
Regras: `SET search_path = pg_catalog, pg_temp`, objetos `cifrai.*` qualificados, sem SQL dinamico, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE` so ao papel certo, acao + auditoria na mesma transacao (sem bloco `EXCEPTION`). Dono: `cifrai_mig`.
- `bo_*` (so `cifrai_backoffice`; grant na V016 se o papel existe, senao `lib/backoffice-grants.sql`): acoes `bo_revoke_sessions`, `bo_disable_user`, `bo_enable_user`, `bo_reset_progress`, `bo_undo_progress_reset`, `bo_schedule_deletion`, `bo_cancel_deletion` (assinatura `admin, sessao, alvo, motivo, request_id, ip, ua`; exigem sessao valida, role owner, step-up <= 5 min, motivo 10..500; retornam `jsonb {ok, code?}` e auditam ate as recusas); `bo_record_read`; sistema (so `cifrai_scheduler`, V022): `bo_list_due_deletions(limite)`, `bo_execute_deletion(user, versao_chave, chave_hmac, request_id)`, `bo_purge_expired_logs(request_id)`; login: `bo_login_lookup`, `bo_login_record_attempt`, `bo_totp_accept_step`, `bo_recovery_code_consume`, `bo_session_create/validate/revoke/stepup`, `bo_account_create/activate`.
- V018 (F1-26.6c): `bo_admin_get(admin, sessao, request_id, ip, ua)` devolve `jsonb` com `admin_id`, `email`, `role`, `totp_secret_enc_b64` (segredo ainda cifrado), `stepup_at`, `last_login_at`, `created_at`; valida a sessao contra o admin (`int_actor_error`), recusa com `{ok:false, code:'SESSION_INVALID'}` e auditoria `admin.get` `denied`; o sucesso nao audita; nunca expoe `password_hash` nem `recovery_code_hashes`. Substitui o cache de e-mail em memoria da API.
- V019 (F1-26.6e): `bo_audit_list(admin, sessao, limit, before_seq, action, result, target, request_id, ip, ua)` devolve `jsonb {ok, items, next_cursor}` (cursor = `chain_seq` decrescente, limite 1..100, filtros por acao/resultado/alvo); valida a sessao (`SESSION_INVALID`/`INVALID_ARGUMENT` gravam `admin.read` `denied`) e audita a propria leitura (`admin.read`, `scope=audit_log`) na mesma transacao; nunca devolve `prev_hash`, `row_hash`, `pii_salt`, `pii_digest`, `ip`, `user_agent` nem `details` cru (so `code`/`scope`). E funcao e nao view porque precisa conferir sessao e auditar; `bo_record_read` ficou intacta. `bo_metrics_daily(from, to)` (sem sessao, como a view; janela 1..366 dias, senao SQLSTATE `CA401`) filtra `users.created_at`/`daily_activity.local_date` antes de agregar; indices `ix_users_created_at` e `ix_daily_activity_local_date` (INCLUDE xp, lessons_completed), `CREATE INDEX` simples (CONCURRENTLY pediria `executeInTransaction=false`). `admin_v_metrics_daily` permanece (contrato da API atual).
- V021 (F1-26.9, A2/M1/B1): papel `cifrai_backoffice_ops` (so CLI; criado fora do Flyway, senha `PG_BACKOFFICE_OPS_PASSWORD` so no shell da VM; GRANT condicional na migracao + `lib/`) e unico com EXECUTE em `bo_account_create`, `bo_account_activate`, `bo_admin_reset_totp`, `bo_deletion_ledger_match`, `bo_reapply_deletion`, `bo_audit_verify`; o `cifrai_backoffice` (API/agendador) perde essas e mantem as demais (inclusive `bo_execute_deletion` e `bo_purge_expired_logs`). `bo_reapply_deletion(user_id, hmac_key bytea, versao, request_id)` calcula o HMAC no banco (`int_hmac_sha256`, SQL puro, igual ao Node) e so age se o par user_id/HMAC esta no ledger. `bo_cancel_deletion` so limpa `disabled_at` se a desativacao veio do agendamento (B1). Pendente: B3 (reason/e-mail em `bo_audit_list` para viewer) e `bo_account_create` com papel explicito.
- `sync_*` (so `cifrai_app`): `sync_get_reset_state`, `sync_archived_event_ids`, `sync_archive_orphan_events` (contrato para a F1-26.3 no cabecalho da secao 6 da V016).
- `int_*`: auxiliares internas, sem `EXECUTE` para ninguem.
- SQLSTATE proprios: `CA001` auditoria imutavel, `CA110` desfecho de login invalido, `CA201`/`CA202` lote de orfaos, `CA301` HMAC invalido.
- Auditoria: `row_hash` cobre `pii_digest` (nao `reason`/`details`); o expurgo LGPD so passa por funcao DEFINER chamada por outro papel. Colunas novas: `users.deletion_requested_at/deletion_source`, `user_progress_state.rebuild_pending`.
- Teste: `db/tests/admin-functions.mjs` (exige `PG_BACKOFFICE_OPS_PASSWORD`; varredura de `pg_proc`, privilegios, login, recusas, reset/desfazer, purga, exclusao, erro forcado). So em Postgres efemero: grava linhas na auditoria (imutavel).

## Testes (contra um Postgres com as migracoes aplicadas)
O driver `pg` e devDependency de `apps/api` (os scripts o resolvem de la, tambem a partir do host). Variaveis padrao do `pg`:
```
PGHOST=127.0.0.1 PGPORT=5432 PGUSER=cifrai_app PGPASSWORD=<PG_APP_PASSWORD> PGDATABASE=cifrai \
  node db/tests/app-privileges.mjs
  node db/tests/progress-model.mjs
```
- `app-privileges.mjs`: sessao como `cifrai_app` (search_path `cifrai`, timezone UTC); DML ok; UNIQUE/CHECK de `users` e `app_settings`;
  DDL negado (CREATE/ALTER/DROP/TRUNCATE/INDEX/SCHEMA/ROLE = `42501`); sem CREATE em `cifrai`/`public`; nenhum privilegio fora do schema
  `cifrai`; CONNECT so no banco `cifrai`; historico do Flyway inacessivel.
- `progress-model.mjs`: privilegios por tabela, FKs `CASCADE`, CHECKs/PK/UNIQUE/NOT NULL por `err.constraint`, `UPDATE`/`DELETE` negados em
  `progress_events`, lote com `unnest + ON CONFLICT (id) DO NOTHING RETURNING`, cascade da exclusao de conta, e rollback sem lixo.
Tudo roda em transacao revertida (usuarios `f1-07-*@example.invalid`). Rodam em `pnpm validate --db` (Postgres efemero) e no job `db` do CI.

## Backup e restore
`infra/scripts/backup.sh` faz `pg_dump -Fc` do banco `cifrai` como `cifrai_mig` (dono do schema; lê tudo, sem superusuário), em `BACKUP_DIR` (padrão `./backups`, ignorado pelo git),
com SHA-256, verificação `pg_restore --list`, criptografia `age` opcional (`BACKUP_AGE_RECIPIENT`; `BACKUP_REQUIRE_ENCRYPTION=1` torna obrigatória), retenção (`BACKUP_KEEP_DAYS`)
e hook `BACKUP_UPLOAD_CMD` para cópia **fora da VM** (o backup local não a substitui; há e-mail e hash de senha). `infra/scripts/restore.sh <dump>` restaura em Postgres efêmero (padrão),
em banco novo (`--target-db`) ou sobre `cifrai` (`--force-overwrite` + confirmação). Papéis não vão no dump; GRANTs/default privileges sim (ACLs), e o restore reaplica `CONNECT`, `PUBLIC` e `search_path`.
Runbooks e o que foi testado: `docs/runbooks/` (backup-restore, upgrade-major-postgres, troca-senha-papeis). Prova: `infra/scripts/test-backup-restore.sh`.

## Recomecar do zero (somente dev, destrutivo)
`docker compose down -v` (apaga o volume `pg_data`; o init recria papeis e schema) e depois `migrate`. Nunca em prod.
- V022 (F1-26.9 rodada 2, N1/N2): papel `cifrai_scheduler` (so o agendador in-process; criado fora do Flyway como `cifrai_backoffice`/`_ops`, senha `PG_SCHEDULER_PASSWORD`; GRANT condicional na migracao + `lib/`) com CONNECT, USAGE no schema e EXECUTE so em `bo_list_due_deletions(integer)` (novo: ids vencidos, 1..500; substitui o SELECT em `admin_v_users`), `bo_execute_deletion(uuid, smallint, bytea, text)` e `bo_purge_expired_logs(text)`; nenhum SELECT/DML/DDL. O `cifrai_backoffice` perde `bo_purge_expired_logs` e nao tem a nova `bo_execute_deletion`. N2: `bo_execute_deletion(user_id, versao_chave, chave_hmac, request_id)` calcula `HMAC-SHA256(chave, lower(uuid))` no banco (`int_hmac_sha256`; chave < 16 bytes ou versao < 1 = CA301); argumentos reordenados de proposito (a assinatura antiga deixa de resolver, 42883, em vez de gravar HMAC de HMAC). A chave agora trafega como parametro ligado na conexao do scheduler (nao ligar log de parametros). `bo_reapply_deletion` repassa a chave. Auditoria da execucao ganha `hmac_key_version`.
- V024 (F1-26.9 rodada 2, N2 residuo): `deletion_hmac_key_fingerprints(key_version smallint PK, fingerprint bytea 32, created_at)`, sem GRANT a ninguem (REVOKE de PUBLIC, `cifrai_app`, scheduler, backoffice e ops). Impressao = `HMAC-SHA256(chave, 'cifrai.deletion-hmac-key.fingerprint.v1')` (separa o dominio; nao e sha256 da chave). Trust on first use: a primeira EXECUCAO real (`bo_execute_deletion` ate o ledger; NOT_DUE/USER_NOT_FOUND nao registram) grava a impressao da versao; depois, chave de impressao diferente na mesma versao devolve `{ok:false, code:'key_mismatch'}` (auditado `denied`, sem valores) em `bo_execute_deletion` e `bo_reapply_deletion` (que so confere, antes do ledger; antes lancava CA303). Auxiliar `int_deletion_key_check(smallint, bytea, boolean)` sem GRANT. Assinaturas inalteradas; `bo_deletion_ledger_match` recebe HMACs, nao chave: nao muda. Limite: quem fizer a 1a execucao de uma versao NOVA com chave falsa fixa a impressao errada (conferir na rotacao); corrigir = DELETE da linha como `cifrai_mig`, por decisao humana. Um ambiente que ja executou exclusoes na versao N registra a impressao na proxima execucao real. Teste: `db/tests/admin-functions.mjs`.
- Provisionamento do papel ops (F1-26.9): `infra/scripts/add-backoffice-ops-role.sh` + `infra/postgres/init/lib/backoffice-ops-grants.sql` (idempotente; `01-roles.sh` o cria se `PG_BACKOFFICE_OPS_PASSWORD` estiver no ambiente do init, uso efemero do `validate --db`). `lib/backoffice-grants.sql` exclui e revoga as 6 funcoes so-CLI do `cifrai_backoffice`. Ordem: papel ops antes da V021, ou o script depois.
- V025 (LGPD, acesso do titular): `ck_user_auth_events_type` ganha `account_export` e `profile_update` (DROP + ADD NOT VALID + VALIDATE). Funcoes SECURITY DEFINER (search_path `pg_catalog, pg_temp`, REVOKE de PUBLIC, EXECUTE so `cifrai_app`; GRANT por nome na propria migracao, sem mudanca no init): `app_account_auth_activity(p_user_id uuid)` -> `(event_type, reason, occurred_at, ip_truncated, user_agent_summary, client_kind)` e `app_account_sync_activity(p_user_id uuid)` -> `(received_at, accepted, duplicate, rejected, ip_truncated, user_agent_summary)`. So linhas do `p_user_id` (usuario existente; NULL/inexistente = vazio), IP so /24 (IPv4) ou /48 (IPv6) como texto CIDR, user agent ate 80 chars, no maximo 200 linhas, mais recentes primeiro; sem device_id/reject_codes/payload. `cifrai_app` segue sem SELECT direto nas tabelas. Teste: `db/tests/account-activity.mjs`.
- V023 (F1-26.9, N5/B5): `ck_user_auth_events_reason` passa a aceitar `deletion_not_pending` (cancelamento de exclusao que nao esta pendente, auditado sem `bad_password`); demais valores iguais aos da V017. Nenhuma view/funcao enumera os motivos. DROP + ADD `NOT VALID` + VALIDATE na mesma transacao (ACCESS EXCLUSIVE ate o COMMIT; scan curto, tabela pequena). Teste: `db/tests/auth-events-reason.mjs`.
