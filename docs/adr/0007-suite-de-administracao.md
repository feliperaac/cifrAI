# ADR-0007: Suíte de administração web e exclusão de conta pelo usuário

Status: aceito em 2026-12-06 (decisões do usuário abaixo; a segunda opinião do Gemini está na última seção). Implementação em andamento (F1-26.1 e F1-26.2 no banco).
Data: 2026-12-06
Relacionados: ADR-0002 (log de eventos, projeções, convidado; este ADR emenda o protocolo de sync), ADR-0004 (sessão, CSRF, rate limit), ADR-0005 (papéis do banco), ADR-0006 (Google, idade, consentimento), F5-06 (LGPD, privacidade), F1-26, F1-27

## Decisões finais de 2026-12-06 (prevalecem sobre o texto abaixo em caso de conflito)

Tomadas pelo usuário depois da segunda opinião do Gemini ("sigo com seus pontos"):

1. **Começar na mesma API, sem serviço nem origem separados.** O admin vira um plugin Fastify com prefixo próprio (`/admin-api`) dentro da API atual, com cookie, sessão, TOTP e rate limit próprios, e o front admin como segunda entrada do Vite (rota não listada, sem service worker, fora do precache, `noindex`, CSP estrita). A proteção de borda é o Cloudflare Access, obrigatório em produção. O serviço `admin-api` em origem separada (`admin.<domínio>`) continua como evolução futura e deve ser fácil de extrair: o plugin não pode importar nada da camada de usuário além de módulos compartilhados. A fatia de Compose/Caddy (F1-26.7) encolhe de acordo.
2. **Banco: manter o papel `cifrai_backoffice` e as funções `SECURITY DEFINER`**, porque só elas garantem ação e auditoria na mesma transação. Regras obrigatórias: `SET search_path = pg_catalog, pg_temp` em toda função, objetos sempre qualificados com esquema, nenhum SQL dinâmico, `REVOKE ALL ... FROM PUBLIC` e `GRANT EXECUTE` só ao `cifrai_backoffice`, e teste automatizado que falha se uma função DEFINER não fixar o `search_path`. RLS não substitui, mas pode complementar nas views.
3. **Reset de progresso sem perda de eventos offline:** o `sync` recusado por `PROGRESS_RESET` não descarta o que o cliente produziu offline. O servidor guarda esses eventos em `progress_events_archive` com a marca `orphaned_by_reset`, e o cliente só limpa cache e fila depois da confirmação do servidor. Se o reset for desfeito, os órfãos entram na conciliação.
4. **LGPD:** o `deletion_ledger` guarda `HMAC(user_id, segredo rotacionável)`, nunca o UUID; depois da exclusão, o payload bruto da auditoria é expurgado e fica só a ação abstrata (base: exercício regular de direitos, LGPD art. 7º, VI). Os prazos (90 dias de logs, 5 anos de auditoria, 30 dias de backup) seguem como proposta até validação jurídica (F5-06).
5. **Hash encadeado da auditoria: mantido**, além do `REVOKE` e do gatilho, e conferido no backup. A exportação diária da auditoria para armazenamento imutável fica como melhoria opcional.

### Notas de implementação da F1-26.2 (2026-12-06, `postgres-db`; prevalecem sobre o texto abaixo)

- **Desvio aceito (F1-26.1): FK `ON DELETE SET NULL` em `user_auth_events.user_id` e `sync_batches.user_id`** (a decisão 5 dizia "sem FK"). Motivo: é a rede de segurança LGPD. Se a conta sumir por um `DELETE FROM users` comum (caminho do próprio usuário, F1-27, ou manutenção), as linhas deixam de apontar para alguém sem depender de a rotina de exclusão ter anonimizado antes. Custo: uma checagem de FK por INSERT e o índice `user_id` já existente. `ip` e `user_agent` continuam sendo anonimizados por `bo_execute_deletion` (a FK só zera `user_id`).
- **Funções** (V016, prefixos): `bo_*` só `cifrai_backoffice`; `sync_*` só `cifrai_app`; `int_*` auxiliares sem nenhum `EXECUTE`. Todas com `SET search_path = pg_catalog, pg_temp`, sem SQL dinâmico, sem bloco `EXCEPTION` (falha = rollback de ação e auditoria). Recusas esperadas (sessão inválida, `STEP_UP_REQUIRED`, `REASON_INVALID`, alvo inexistente, estado incompatível) gravam auditoria `denied` e retornam `{ok:false, code}`; a API precisa dar COMMIT. O banco valida sessão, role `owner`, step-up de até 5 min (`admin_sessions.stepup_at`, gravado por `bo_session_stepup` depois do anti-replay do passo TOTP) e motivo de 10 a 500 caracteres. Teste que percorre `pg_proc`: `db/tests/admin-functions.mjs`.
- **Expurgo da auditoria sem quebrar o hash:** `row_hash` passou a cobrir `pii_digest = sha256(sal || reason || details)` em vez de `reason`/`details` (colunas novas `pii_salt`, `pii_digest`, `expunged_at`; linhas antigas sem digest seguem a fórmula anterior). O expurgo zera `reason`/`details` e apaga o sal; a cadeia continua conferível. O gatilho de imutabilidade só admite esse UPDATE, de forma exata, quando `session_user <> current_user` (isto é, dentro de função `SECURITY DEFINER` chamada por outro papel); UPDATE/DELETE/TRUNCATE diretos barram até `cifrai_mig`.
- **Retenção de 5 anos da auditoria:** como a tabela é append-only, não existe purga por prazo; fica como pendência da F5-06/F1-26.9 (exige âncora do hash e migração própria).
- **Reset e desfazer:** `bo_undo_progress_reset` restaura os eventos (com o `server_seq` original), sobe `progress_epoch` e liga `user_progress_state.rebuild_pending`; **não reprojeta**. Contrato da F1-26.3: com `rebuild_pending = true` quem lê o estado (sync, `GET /v1/progress`) reconstrói por replay sob `FOR UPDATE` e limpa o flag; órfãos ficam no arquivo até a conciliação (purga 30 dias após o desfazer). `sync_get_reset_state` devolve `progress_epoch`, `reset_cutoff` (reset mais recente não desfeito) e `rebuild_pending`.
- **Exclusão:** `users.deletion_requested_at` e `users.deletion_source` (`self`|`admin`), amarrados a `deletion_scheduled_for` por CHECK; a API do usuário (F1-26.5) grava os três juntos. O HMAC do `user_id` é calculado pelo processo admin e passado a `bo_execute_deletion` (o segredo nunca entra no banco).

### Notas de implementação da F1-26.3 (2026-12-06, `backend-api`; prevalecem sobre o texto abaixo)

- **Protocolo (emenda ao ADR-0002):** `POST /v1/sync` aceita `progressEpoch` opcional no envelope. `PROGRESS_RESET` é um código de rejeição **por evento** (HTTP 200, formato de resultado do sync, o mesmo caminho que cliente antigo já trata como rejeição definitiva), não um erro HTTP. A resposta traz `state.progressEpoch` (também em `GET /v1/progress` e em `GET /v1/auth/me`; ausente no cache antigo vale 0).
- **Regras no servidor** (só com reset ativo, isto é, `reset_cutoff` não nulo; o app usa apenas `sync_get_reset_state`, `sync_archived_event_ids`, `sync_archive_orphan_events`): id já arquivado → `PROGRESS_RESET` (sem novo órfão); `progressEpoch` do cliente menor que a do servidor → todo evento novo vira `PROGRESS_RESET` + órfão; `effective_ts` anterior ao `reset_cutoff` → idem. Órfãos não consomem cota nem tocam projeções, aparelho ou claim. Sem reset ativo (nunca houve, ou foi desfeito) a época antiga **não** recusa nada, para não perder eventos que não teriam onde ser arquivados.
- **Rebuild:** `rebuildUserProjections` (`apps/api/src/progress/rebuild.ts`) reaproveita a mesma dobra do sync (`projectEvents`, extraída para `projection.ts`; não havia rebuild antes, só o fold incremental). Roda sob `lockState` (FOR UPDATE) no início de cada sync e antes de `GET /v1/progress` quando `rebuild_pending = true`, e limpa o flag na mesma transação. Soma 1 a `state_version`; não mexe em `progress_epoch`.
- **Cliente (mínimo):** o engine envia a época do snapshot em cache; ao ver `PROGRESS_RESET` num resultado, depois de drenar o outbox, chama `storage.resetAccountProgress()` (apaga snapshot, confirmados e a quarentena de conta com esse código; mantém o outbox novo e a sessão) e baixa o estado novo. A UI de aviso é da F1-26.8.

### Notas de implementação da F1-26.4 (2026-12-07, `backend-api`; prevalecem sobre o texto abaixo)

- **Gravação:** a API só faz `INSERT` (sem `RETURNING`) em `user_auth_events` e `sync_batches`, no próprio caminho da requisição, e é **fail-open**: erro ao gravar vira `warn` sem IP/UA/e-mail e a operação segue. `login_failed` usa `bad_password`, `unknown_email` (sem `user_id`), `rate_limited` (limite por e-mail, sem `user_id`) e `account_disabled` (também para conta em exclusão, o CHECK não tem valor próprio). `me`/guard bloqueados não geram evento. `sync_batches` guarda contagens e códigos de rejeição; duração e época só no log de aplicação (não há colunas).
- **Conta bloqueada:** `403 ACCOUNT_DISABLED` / `403 ACCOUNT_PENDING_DELETION` no login (senha ou Google corretos), em `GET /v1/auth/me` e no guard de `/v1`; pendente de exclusão prevalece. Senha errada devolve sempre `401 INVALID_CREDENTIALS`; sessão revogada/expirada continua `401`. Os dois 403 limpam o cookie. O cliente trata o 403 como sessão expirada (outbox preservado) até a tela da F1-26.8.

### Notas de implementação da F1-26.5 (2026-12-12, `backend-api`; prevalecem sobre o texto abaixo)

- **Rotas:** `POST /v1/account/deletion` (sessão + corpo `confirmation: "EXCLUIR"` exato + prova: `password` ou `credential` do Google, exatamente uma; `immediate` opcional) e `DELETE /v1/account/deletion` (cancelar). O campo é `confirmation` (não `confirm`). Limites: 5/hora por usuário e 10/hora por IP no POST; no DELETE 20/15 min por IP e 8 falhas/15 min por e-mail.
- **Quem agenda e quem apaga:** as funções `bo_*` exigem sessão de admin e só o `cifrai_backoffice` as executa, então o caminho do titular é SQL parametrizado do papel `cifrai_app` (`UPDATE users` + revogação de sessões, numa transação), com as mesmas colunas e `source = 'self'` de `bo_schedule_deletion`. Quem **executa** é só o `AccountDeletionExecutor` (`bo_execute_deletion`, com o HMAC calculado no processo do back-office); a API pública não ganhou credencial do back-office.
- **"Excluir agora"** = agendar com `scheduled_for = now()` (conta bloqueada e sessões revogadas na hora; sem janela, não cancelável) e apagar na **próxima rodada do executor**. O agendador da F1-26.6 deve rodar o `runDue()` com cadência curta (ex.: a cada minuto) para isso valer como "na hora".
- **Cancelar sem sessão:** a conta em exclusão não tem sessão (ADR, decisão 8), então o `DELETE` recebe a mesma reautenticação (`email`+`password`, ou `credential` do Google) e **não** cria sessão nem token: o cliente faz o login normal depois. Só cancela o que o próprio titular pediu (`source = 'self'`) e dentro da janela (`scheduled_for > now`); pedido do suporte ou vencido dá `409 DELETION_NOT_CANCELLABLE`, sem pendência `409 DELETION_NOT_PENDING`. O `disabled_at` só é limpo se foi a exclusão que o gravou (`disabled_at = deletion_requested_at`), para não reativar quem o suporte desativou.
- **Data no erro:** `403 ACCOUNT_PENDING_DELETION` passa a levar `error.details.scheduledFor` (ISO UTC), campo aditivo do formato único; só aparece depois da prova de credencial (login) e nunca em senha errada.
- **V017 usado:** `sync_batches.duration_ms/progress_epoch` gravados pelo sync; `login_failed` com `reason = 'pending_deletion'` para conta em exclusão. Eventos `deletion_requested`/`deletion_cancelled` gravados pela API (fail-open).

### Notas de implementação da F1-26.6, fatia A (2026-12-12, `backend-api`; prevalecem sobre o texto abaixo)

- **Plugin e config:** `apps/api/src/admin/` (plugin Fastify em `/admin-api`, sem importar a camada de usuário além de utilitários genéricos: hasher argon2, `AttemptLimiter`, `errors`). Só é registrado com `ADMIN_ENABLED=1`, e então a API **recusa subir** sem `ADMIN_ORIGIN` https, `ADMIN_SESSION_SECRET` (≠ `SESSION_SECRET`), `ADMIN_TOTP_KEY` (32 bytes), `DELETION_HMAC_KEY` (+versão), `PG_BACKOFFICE_PASSWORD` e, em produção, `CF_ACCESS_*`. Pool próprio do `cifrai_backoffice` (usuário fixo no código; ignora `DATABASE_URL`).
- **Portões por requisição:** `Host` ≠ `ADMIN_ORIGIN` → 404 (o app não enxerga o admin); Cloudflare Access (JWT RS256 via `jose`/JWKS do time) → 403 `ACCESS_DENIED`; método não seguro exige `Origin` exato (403 `CSRF_REJECTED`) e `application/json` (415); depois sessão + `X-CSRF-Token` (HMAC do token de sessão, por sessão). Todas as respostas: `X-Robots-Tag: noindex, nofollow`, `Cache-Control: no-store`.
- **Login de uma etapa** (`code` = TOTP ou recovery code), 401 `INVALID_CREDENTIALS` idêntico para e-mail inexistente, senha errada, código errado e conta inativa/desativada (argon2 de fachada para igualar o tempo). Limites: 5/15 min por IP (rate-limit) e por conta (reserva antes do verify, sucesso devolve; vale também para e-mail inexistente), step-up 5 falhas/15 min por admin, 120 req/min por sessão.
- **Banco:** o serviço só chama `bo_*`. Recusa esperada (`{ok:false}`) volta com COMMIT (`withTransaction` só dá ROLLBACK em exceção). Falha de login grava `admin.login_failed` com `outcome` (conta inativa usa `unknown_admin` com o `admin_id`).
- **Lacuna no banco (para o `postgres-db`):** não há função que devolva e-mail/segredo TOTP/papel por `admin_id`; `/me` e o step-up usam um cache em memória `sessionId -> e-mail` preenchido no login (reiniciar a API derruba as sessões). Proposta: `bo_admin_get(p_admin_id uuid)` (e-mail, `totp_secret_enc`, papel) e remover o cache.
- **Step-up:** `POST /admin-api/auth/stepup` (TOTP novo; recusas auditadas `admin.stepup` denied); guard `createRequireStepUp(service)` (`onRequest: [authenticate, requireStepUp]`) para as ações destrutivas da fatia B.

### Notas de implementação da F1-26.6b, rodada B1 (2026-12-12, `backend-api`; prevalecem sobre o texto abaixo)

- **Cache de e-mail removido:** `/me` e o step-up leem o admin por `bo_admin_get(admin_id, session_id)` (V018): sobreviver a reinício da API deixou de depender de memória. Recusa (`SESSION_INVALID`) vira 401 e grava `admin.get` `denied`; sucesso não audita.
- **Leituras (só views `admin_v_*`):** `GET /users` (busca por e-mail/nome "contém" com `%`, `_` e `\` escapados, ou UUID exato; filtros `status`, `provider`, `createdFrom/To`; cursor opaco `(created_at, id)` com microssegundos em texto, limite 1..100), `/users/:id`, `/users/:id/{auth-events,sync-batches,sessions,progress-resets}` e `/metrics/daily` (janela até 366 dias). Lista com e-mail mascarado (`j***@dominio`) e sem nome; detalhe com e-mail completo. Detalhe e logs de usuário chamam `bo_record_read` (escopos `user_detail`, `auth_events`, `sync_batches`, `sessions`, `progress_resets`) na mesma transação, depois de confirmar que o usuário existe (404 não audita); recusa = 401 e nenhum dado sai. Lista e métricas não auditam (sem dado pessoal além do e-mail mascarado).
- **Lista sem `last_activity_date`:** a view é `security_barrier` e o subselect correlato rodaria para toda linha antes de `ORDER BY/LIMIT` (200 ms com 50 mil usuários; sem a coluna, 10 ms). Só o detalhe a lê.
- **Lacunas no banco (`postgres-db`):** (1) não há view/função para o `admin_audit_log` (o backoffice não tem `SELECT`), então a leitura da auditoria pela API fica para a B2 depois de uma `admin_v_audit_log` (sem `prev_hash`, `row_hash`, `pii_salt`, `pii_digest`) ou de `bo_audit_list`, mais um escopo `audit_log` em `bo_record_read`. (2) `admin_v_metrics_daily` agrega a tabela inteira de `users` e `daily_activity` antes do filtro de datas (o predicado só desce na lista de dias): 4 varreduras completas, 197 ms com 50 mil usuários e 500 mil linhas. Aceitável no MVP; correção sugerida: função `bo_metrics_daily(from, to)` com índices em `daily_activity(local_date)` e `users(((created_at AT TIME ZONE 'UTC')::date))`.

## Contexto

O usuário pediu uma página de administração **não listada** no app para acompanhar cadastros e logs de usuário, limpar o progresso de uma conta quando solicitado e operar a conta (revogar sessões, desativar, excluir). Pediu também que o próprio usuário possa **excluir a conta no perfil** (F1-27).

O que já existe e condiciona o desenho:

- Um processo de API (Fastify), réplica única, rate limit em memória; cookie `__Host-cifrai_sid` (`SameSite=Lax`) no navegador e Bearer no APK; CSRF por `Origin` em `/v1` (ADR-0004).
- Papéis `cifrai_admin` (superusuário de bootstrap), `cifrai_mig` (dono do schema) e `cifrai_app`. Os **default privileges** dão a `cifrai_app` `SELECT/INSERT/UPDATE/DELETE` em **toda tabela nova**: qualquer tabela administrativa nasce legível e gravável pela app se a migração não revogar. O nome `cifrai_admin` já está tomado pelo superusuário: o papel do back-office precisa de outro nome.
- Papéis nascem só no `initdb` (volume vazio); banco existente precisa de script idempotente + runbook (como `harden-postgres.sh`).
- `progress_events` é append-only para a app; o estado é projeção (XP/streak com `state_version`, `daily_activity`, `lesson_progress`, `review_cards`), determinística para qualquer permutação e loteamento dos eventos (ADR-0002, critério 3). O cliente guarda outbox e cache e pode ficar dias offline. **Não existe hoje** comando de rebuild de projeções (o ADR-0002 §4 o prevê).
- Exclusão de conta = `DELETE FROM users` com `ON DELETE CASCADE` (ADR-0002, ADR-0004); ainda sem rota.
- Prod atrás de túnel Cloudflare; o Caddy só confia no IP real vindo do túnel. O container `web` é um Caddy estático com CSP própria (`infra/caddy/Caddyfile.web`); o SW faz precache de `**/*.{js,css,html,...}`.

## Decisões

### 1. Identidade do administrador

- **Tabela própria `admin_accounts`**, sem relação com `users` (nem flag `is_admin`). Um administrador não é um aluno com poderes: credenciais, sessões, rate limit e superfície de ataque separados. Comprometer o login público (enumeração, sessão roubada, Google) não dá acesso administrativo.
- Credenciais: e-mail + senha argon2id (mesma lib e parâmetros do ADR-0004) + **TOTP obrigatório** (RFC 6238, SHA-1, 6 dígitos, passo de 30 s, janela ±1). TOTP implementado com `node:crypto` (HMAC + truncamento, ~40 linhas, testado com os vetores do RFC 6238) em vez de dependência nova. **Anti-replay:** grava `totp_last_step`; código de passo ≤ último aceito é recusado. Segredo TOTP gravado **cifrado** (AES-256-GCM com `ADMIN_TOTP_KEY` do ambiente do container admin), para que um dump do banco não permita gerar códigos. **10 códigos de recuperação** de uso único, guardados como hash (argon2id), mostrados uma vez.
- Sessão administrativa: token opaco como no ADR-0004 (HMAC com `ADMIN_SESSION_SECRET`, distinto do `SESSION_SECRET`), tabela `admin_sessions`, cookie `__Host-cifrai_adm`, `HttpOnly; Secure; SameSite=Strict`. **Ociosa 15 min, absoluta 8 h**, sem "lembrar-me". **Step-up:** ações destrutivas exigem TOTP digitado nos últimos 5 min (`admin_sessions.stepup_at`), além da confirmação dupla (decisão 6).
- WebAuthn/passkeys (resistente a phishing) fica como evolução; com Cloudflare Access na frente o risco de phishing do TOTP cai. Reavaliar se houver mais de um administrador.
- **Bootstrap sem segredo no git:** comando de CLI no container admin, executado por quem já tem shell na VM: `docker compose --profile admin run --rm admin-api node dist/admin-cli.js create-admin --email <e-mail>`. A senha é lida do TTY (sem eco, nunca por argv ou env); o CLI imprime o `otpauth://` (e QR em ASCII) **uma vez**, exige um código TOTP válido para confirmar e só então ativa a conta. O mesmo CLI cobre `reset-totp` e `disable-admin` (recuperação fora de banda). Nenhuma rota HTTP cria administrador.
- Um único papel funcional (`owner`) no MVP; a coluna `role` existe para permitir `viewer` (só leitura) depois sem migração destrutiva.

### 2. Onde roda

- **Origem separada:** `admin.<domínio>` em prod; `admin.localhost` em dev (o navegador resolve `*.localhost` para loopback; o Caddy emite certificado interno). Principal motivo: um XSS no app do aluno (origem principal) não consegue chamar a API administrativa com o cookie do admin, porque é outra origem e o cookie é `__Host-` e `Strict`. A origem principal responde **404** em `/admin*`.
- **Processo separado, mesma imagem:** novo serviço `admin-api` no Compose, construído da **mesma imagem da API** (tag = SHA, "build uma vez, promove"), com outro entrypoint (`dist/admin-server.js`, fábrica `buildAdminApp`) e **credencial de banco própria** (`cifrai_backoffice`). O processo público nunca tem a senha do papel administrativo; um RCE na API pública não ganha os poderes do back-office. Serviço sob `profiles: [admin]`: em prod pode ficar desligado e ser ligado só quando necessário. Custo: +1 container (~80-120 MB de RAM), +1 conjunto de variáveis (`PG_BACKOFFICE_PASSWORD`, `ADMIN_SESSION_SECRET`, `ADMIN_TOTP_KEY`, `ADMIN_ORIGIN`, opcionais `CF_ACCESS_*`).
- **Front:** segunda entrada do Vite em `apps/web` (`admin.html` → `dist/admin/`), reaproveitando tokens de design e componentes; **sem** registro de service worker, **fora do precache** do SW do app (`globIgnores: ['admin/**']` e `navigateFallbackDenylist` para `/admin`), sem manifest. Servido pelo container `web` num bloco de site próprio do `Caddyfile.web`, com CSP própria (decisão 7). Desktop primeiro (é ferramenta interna), mas utilizável em 360 px. Strings no catálogo, como no resto do front.
- **Não listado ≠ protegido:** nada de link no app, `X-Robots-Tag: noindex, nofollow` em toda resposta da origem admin e **sem** entrada em `robots.txt` (ela anunciaria o caminho). A proteção real são as decisões 1, 3 e 7.
- **Cloudflare Access (opcional, recomendado em prod):** aplicação Access no hostname admin (política por e-mail do administrador). Quando `CF_ACCESS_TEAM_DOMAIN` e `CF_ACCESS_AUD` estão definidos, o `admin-api` **valida** o `Cf-Access-Jwt-Assertion` (assinatura pelos certificados do time, `aud`, `exp`) com `jose` (já dependência, ADR-0006) e recusa sem ele; isso fecha o desvio de quem alcance o Caddy sem passar pelo túnel. Em dev fica desligado. Access é camada externa, não substitui senha + TOTP.

### 3. Papel de banco e privilégio mínimo

- Novo papel **`cifrai_backoffice`** (`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`, mesmos `search_path`, `timezone`, `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout` do `cifrai_app`; `statement_timeout` maior, 30 s, para relatórios). Criado em `infra/postgres/init/01-roles.sh` (volume vazio) e por `infra/scripts/add-backoffice-role.sh` idempotente para bancos existentes (senha por `\getenv`, como no init) + runbook.
- **Leitura só por views sanitizadas**, donas `cifrai_mig`, com `GRANT SELECT` ao back-office: `admin_v_users` (id, e-mail, nome, método de login como booleano `has_password`/`has_google`, **faixa etária** `<18`/`18+` em vez da data, `guardian_consent_at`, fuso, `created_at`, `disabled_at`, `deletion_scheduled_for`, XP, streak, última atividade), `admin_v_user_sessions` (sem `token_hash`), `admin_v_auth_events`, `admin_v_sync_batches`, `admin_v_metrics_daily` (agregados). `password_hash`, `google_sub`, `token_hash` e `birth_date` **nunca** são visíveis ao back-office. Sem `GRANT` direto em tabela base.
- **Escrita só por funções `SECURITY DEFINER`**, donas `cifrai_mig`, `SET search_path = cifrai, pg_temp`, `REVOKE EXECUTE ... FROM PUBLIC` e `GRANT EXECUTE` só ao back-office. Cada função valida argumentos, faz a ação **e** grava a linha de auditoria na **mesma transação** (não há como agir sem auditar): `admin_revoke_sessions`, `admin_disable_user`/`admin_enable_user`, `admin_reset_progress`, `admin_undo_progress_reset`, `admin_schedule_deletion`/`admin_cancel_deletion`, `admin_update_user_profile` (só nome e fuso), `admin_record_read` (auditoria de leitura de detalhe). Regras: identificadores qualificados, nada de SQL dinâmico (ou só `format('%I')`), `RAISE` com código próprio mapeado pela API.
- As funções recebem `admin_id`, `request_id`, IP e UA do processo admin; o banco não autentica o administrador. Isso é aceitável porque só o processo admin tem a credencial `cifrai_backoffice`; registrado como limite conhecido.
- **Toda migração que cria tabela administrativa revoga a app:** `REVOKE ALL ON <tabela> FROM cifrai_app` (os default privileges dão DML completo). Exceção desenhada: `user_auth_events` e `sync_batches` com `REVOKE SELECT, UPDATE, DELETE, TRUNCATE` (a app só insere). Teste de privilégios no `validate --db` cobre os dois papéis.

### 4. Trilha de auditoria imutável

- Tabela `admin_audit_log` (`id bigint identity`, `occurred_at`, `admin_id`, `action`, `target_user_id uuid NULL` sem FK, `reason text`, `request_id`, `ip inet`, `user_agent varchar(200)`, `result` `ok|denied|error`, `details text CHECK (details IS JSON OBJECT)` com contagens antes/depois, `prev_hash bytea`, `row_hash bytea`).
- Imutabilidade em três camadas: (a) `REVOKE ALL` de app e back-office (inserção só pelas funções); (b) gatilho `BEFORE UPDATE OR DELETE` e `BEFORE TRUNCATE` que levanta exceção, de modo que nem o dono altera sem uma migração visível no git; (c) **hash encadeado** `row_hash = sha256(prev_hash || forma canônica da linha)` com `sha256()` nativo (sem `pgcrypto`), serializado por `pg_advisory_xact_lock`. Volume esperado é baixo; a serialização não é gargalo. Comando `admin-cli verify-audit` recalcula a cadeia; o `backup.sh` grava o último `row_hash` e a contagem no nome/manifesto do backup, ancorando a cadeia fora do banco (detecta reescrita por superusuário, que as camadas a e b não impedem).
- **O que se registra:** login do admin (ok, senha errada, TOTP errado, bloqueio), logout, step-up, **leitura** do detalhe de uma conta e de logs de um usuário (prestação de contas LGPD), toda ação da decisão 6 (inclusive negadas e com erro), exportações, e o próprio `verify-audit`. Nunca: senha, código TOTP, token, e-mail do alvo (só o `uuid`). O campo `reason` é obrigatório nas ações e tem orientação na UI para não conter dado pessoal (usar número do chamado).
- Retenção: **5 anos** (proposta; base legal de cumprimento de obrigação/exercício de direitos, a confirmar na F5-06). Após exclusão da conta a linha só tem o `uuid`, que deixa de apontar para alguém.

### 5. Logs de usuário

- `user_auth_events` (escrita pela API pública, só `INSERT`): `register`, `login_ok`, `login_failed` (motivo: `bad_password`, `unknown_email`, `rate_limited`, `account_disabled`), `google_login`, `google_signup`, `logout`, `sessions_revoked`, `deletion_requested`, `deletion_cancelled`, `progress_reset_seen`. Colunas: `user_id NULL` (sem FK: falha com e-mail desconhecido grava `NULL` e **não** grava o e-mail), `occurred_at`, `ip inet`, `user_agent varchar(200)` (truncado), `client_kind`. A gravação no caminho de falha não pode derrubar o login: erro vira log de aplicação.
- `sync_batches` (uma linha por `POST /v1/sync`): `user_id`, `device_id`, contagens `accepted/duplicate/rejected`, códigos de rejeição agregados, `received_at`, IP. Os eventos em si já estão em `progress_events`.
- **Retenção:** IP e UA completos por **90 dias**; depois a linha é apagada (eventos de auth) ou anonimizada (`ip` e `user_agent` nulos em `sync_batches`, mantida para métricas por 1 ano). Purga diária pela função `purge_expired_logs()` (`SECURITY DEFINER`), chamada por um agendador dentro do `admin-api` **e** pelo `admin-cli purge` (para quando o perfil admin estiver desligado; documentar cron do host). Prazo precisa estar na política de privacidade da F5-06.
- O IP só é confiável depois da F5-06 (M3: Caddy vê o IP real). Até lá o painel mostra o aviso.

### 6. Ações destrutivas

Regras comuns: motivo obrigatório (10 a 500 caracteres), step-up TOTP ≤ 5 min, confirmação dupla na UI (resumo do impacto com contagens + digitar o e-mail da conta alvo), rate limit próprio, auditoria na mesma transação, `Idempotency-Key` para não duplicar ação em reenvio.

**Revogar sessões:** `revoked_at = now()` em todas as sessões ativas do usuário. Reversível só por novo login (natural).

**Desativar/reativar conta:** coluna nova `users.disabled_at`. Login, `me` e o guard passam a recusar com `403 ACCOUNT_DISABLED`; sessões revogadas na mesma transação. Reversível.

**Limpar progresso (reset), com reversão por janela de 30 dias** (emenda ao ADR-0002):

1. Numa transação: `SELECT ... FOR UPDATE` no `user_progress_state` (o mesmo lock do sync, então não corre contra um sync em andamento); move os eventos do usuário para `progress_events_archive` (mesmas colunas + `reset_id`); apaga `daily_activity`, `lesson_progress`, `review_cards` do usuário; zera o estado, **incrementa `progress_epoch`** (coluna nova) e `state_version`; grava `progress_resets(id, user_id, reset_at, event_count, xp_before, undone_at, purged_at)`; grava a auditoria. `guest_claims` **fica** (o outbox antigo do convidado não pode ser reimportado).
2. Sync após o reset: evento cujo `id` está no arquivo → `rejected` com código novo `PROGRESS_RESET`; evento com `effective_ts` (já limitado pelo servidor) anterior ao `reset_at` → `rejected PROGRESS_RESET`. Assim um aparelho que estava offline não ressuscita o progresso antigo.
3. Cliente: `GET /v1/progress` e a resposta do sync passam a trazer `progressEpoch`; ao ver um epoch maior que o local, o app apaga cache e outbox da conta, mostra aviso ("seu progresso foi reiniciado a pedido") e grava `progress_reset_seen`. Cliente antigo sem o campo: recebe `rejected` (remove do outbox, ADR-0002) e o estado novo pelo `state_version`; o cache antigo se corrige no próximo pull.
4. **Desfazer** (≤ 30 dias, nenhum evento novo é perdido): move os eventos de volta, apaga projeções e **reconstrói por replay** de todos os eventos do usuário pela mesma dobra do sync (pré-requisito: extrair `rebuildUserProjections(userId)` do serviço de sync, usando a propriedade de determinismo do ADR-0002). Eventos aceitos depois do reset continuam e entram no replay. Incrementa `progress_epoch` de novo.
5. Após 30 dias a purga apaga o arquivo daquele reset (`purged_at`). Não há `pg_dump` por ação: o arquivo é o "backup prévio" da ação, e o backup noturno criptografado (ADR-0005) é a segunda linha. O reset pelo próprio usuário (se vier a existir) usa o mesmo caminho.
6. O replay é a operação de mais risco: roda em transação, para um usuário, com `statement_timeout` próprio; teste de propriedade "reset + desfazer = estado idêntico ao anterior".

**Exclusão de conta** (mesmo caminho para o admin e para o usuário, decisão 8): agenda exclusão com janela de 7 dias, ou imediata quando o pedido for do titular dizendo que não quer janela.

### 7. Rate limit, CSRF, CSP e cabeçalhos (origem admin)

- Rate limit (`@fastify/rate-limit`, já dependência; armazenamento em memória, réplica única): login 5/15 min por IP; **bloqueio por conta** após 5 falhas de senha ou TOTP (15 min, `AttemptLimiter` do ADR-0004 com reserva antes do verify); API 120/min por sessão; ações destrutivas 10/hora por administrador; CLI sem limite (exige shell).
- CSRF: `SameSite=Strict` + a mesma checagem de `Origin` do ADR-0004 (lista de origens = só `ADMIN_ORIGIN`) + só `application/json`. Sem CORS (mesma origem: o Caddy roteia `admin.<domínio>/api/*` para o `admin-api`).
- Cabeçalhos da origem admin: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'` (sem Google, sem `unsafe-inline`), `X-Robots-Tag: noindex, nofollow`, `Cache-Control: no-store` em toda a API e no HTML, `Referrer-Policy: no-referrer`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, `Permissions-Policy` vazio (sem microfone), HSTS.
- Erros no formato único `{error:{code,message}}`; mensagens de login genéricas (sem dizer se o e-mail admin existe).

### 8. Exclusão de conta pelo próprio usuário (F1-27)

- **Rota:** `POST /v1/account/deletion` (autenticada, CSRF do ADR-0004) e `DELETE /v1/account/deletion` (cancelar). Tela em Perfil → "Excluir minha conta".
- **Reautenticação:** conta com senha → `password` no corpo (verificação argon2 com o `AttemptLimiter` por e-mail); conta só Google → `credential` (ID token novo do Google, validado como no ADR-0006 e com `iat` ≤ 5 min e `sub` igual ao da conta). Sem reautenticação válida: `401 REAUTH_REQUIRED`.
- **Confirmação explícita:** a UI mostra o que será apagado e exige digitar `EXCLUIR`; o corpo leva `confirm: "EXCLUIR"` (validado no servidor). Rate limit 5/hora por usuário.
- **Janela de arrependimento:** padrão **7 dias** (`users.deletion_scheduled_for`); o usuário pode escolher "excluir agora" (sem janela). Durante a janela a conta fica **desativada** (`disabled_at`) e **todas as sessões são revogadas** na mesma transação. Login na janela não entra no app: responde `403 ACCOUNT_PENDING_DELETION` com a data, e a tela oferece "Cancelar exclusão" (que exige a mesma reautenticação e reativa a conta). Pedido de exclusão via suporte segue a mesma regra, executado pelo admin (`admin_schedule_deletion`), com o motivo "pedido do titular, chamado N".
- **Execução:** job diário (mesmo agendador da purga) chama `execute_due_deletions()` (`SECURITY DEFINER`): `DELETE FROM users` (cascata apaga e-mail, nome, data de nascimento, consentimento, sessões, eventos, projeções, dispositivos, `guest_claims`); `progress_events_archive` e `progress_resets` também em cascata. Antes do delete, na mesma transação: `user_auth_events` e `sync_batches` do usuário são **anonimizados** (`user_id`, `ip`, `user_agent` nulos), e grava-se o `deletion_ledger`.
- **O que fica:** `deletion_ledger` (`user_id uuid`, `requested_at`, `scheduled_for`, `executed_at`, `source self|admin`, sem e-mail nem outro dado); `admin_audit_log` (só o `uuid`); contagens agregadas de métricas. Backups criptografados mantêm os dados até a rotação (30 dias, a confirmar no runbook de backup) e a política de privacidade da F5-06 deve dizer isso. **Restore:** o runbook passa a exigir `admin-cli reapply-deletions` depois de restaurar (apaga todo `user_id` do ledger que reaparecer).
- **Cliente:** ao concluir o pedido, o app apaga os dados locais da conta (outbox, cache, como no logout do ADR-0002 §7); eventos ainda não sincronizados são descartados (o usuário está excluindo). O APK segue o mesmo fluxo (Bearer revogado).
- E-mail de confirmação fica para quando houver envio de e-mail (fora do MVP); registrado como limitação.

## Opções consideradas

| Tema | Opção | Por que não |
|---|---|---|
| Identidade | Flag `is_admin` em `users` | Compartilha credencial, sessão e superfície do login público; Google e cadastro aberto viram caminho para admin |
| Identidade | Só Cloudflare Access, sem login próprio | Camada única; dev sem Access; uma configuração errada no painel da Cloudflare expõe tudo |
| Execução | Plugin `/v1/admin` no mesmo processo e papel `cifrai_app` | Mais simples, mas comprometer a API pública dá poder de admin e o mesmo-origem expõe o admin a XSS do app |
| Execução | Plugin no mesmo processo com segundo pool `cifrai_backoffice` | Separa no banco, mas a senha do back-office fica na memória do processo público; ganho pequeno sobre a opção escolhida, que custa só um container |
| Execução | App/repositório separado (`apps/admin`) | Duplica build, CI e imagem; viola "build uma vez" sem ganho |
| Banco | `GRANT` de DML ao back-office | Ação sem auditoria possível; com funções definer a auditoria é inevitável |
| Auditoria | Só `REVOKE` + gatilho | Não detecta reescrita por superusuário/restauração adulterada; o hash custa pouco no volume previsto |
| Auditoria | Serviço externo de log (WORM) | Custo e dependência externa; reavaliar com mais administradores |
| Reset | `DELETE` dos eventos + `pg_dump` antes | Desfazer exigiria restore parcial manual; cliente offline ressuscitaria o progresso |
| Reset | Só marcador de corte sem mover eventos | Toda leitura e projeção teria de filtrar pelo corte; mais lugares para errar |
| Exclusão | Anonimizar a conta em vez de apagar | Retém dados sem necessidade; a cascata já existe e é testável |

## Consequências

- Positivas: separação forte (origem, processo, credencial de banco, sessão); auditoria que não pode ser pulada pelo código da API; reset reversível que respeita o offline-first; exclusão pelo titular cumpre a LGPD (art. 18, VI) com trilha mínima.
- Negativas: +1 serviço e 3 segredos novos; papel novo exige script para bancos existentes; emenda ao protocolo de sync (`PROGRESS_RESET`, `progressEpoch`) e ao modelo (`users.disabled_at`, `users.deletion_scheduled_for`, `user_progress_state.progress_epoch`); hooks novos no caminho de login (`ACCOUNT_DISABLED`, `ACCOUNT_PENDING_DELETION`, gravação de `user_auth_events`); rebuild de projeções precisa ser extraído do sync.
- Riscos: (1) replay errado no desfazer do reset (mitigar com teste de propriedade); (2) funções `SECURITY DEFINER` com `search_path` ou validação errados viram escalonamento (revisão do `security-reviewer` + teste de privilégios); (3) perda do `ADMIN_TOTP_KEY` invalida os TOTP (recuperação por `admin-cli reset-totp`); (4) purga/exclusão dependem de agendador: se o perfil admin estiver desligado, a exclusão atrasa (mitigar com cron do host chamando o CLI e alerta no painel); (5) logs de IP antes da F5-06 podem registrar o IP do túnel.

## Perguntas obrigatórias

- **Custo de reverter:** baixo antes de dados reais (tabelas novas, papel novo, serviço opcional). Depois, a auditoria e o ledger são imutáveis por desenho: reverter significa parar de gravar, não apagar. A emenda de sync é aditiva (código de rejeição e campo novos).
- **Compose dev/prod:** serviço `admin-api` sob `profiles: [admin]` nos dois; site `admin.localhost`/`admin.<domínio>` no Caddy; mesma imagem; segredos por env. Dev pode ligar sempre; prod liga quando necessário.
- **APK/Capacitor:** admin não entra no APK. O APK ganha o tratamento de `progressEpoch`, `ACCOUNT_DISABLED`/`ACCOUNT_PENDING_DELETION` e a tela de exclusão (mesmo código web).
- **LGPD/segurança:** é o centro do ADR: minimização nas views, auditoria de leitura, retenção de logs (90 dias), exclusão pelo titular com janela, ledger para restore, backups na política de privacidade. Exige revisão do `security-reviewer` e alinhamento de textos com a F5-06.

## Como validar / critérios de aceite

1. `validate --db`: Flyway do zero e sobre o estado anterior; teste de privilégios: `cifrai_backoffice` não lê `users`/`sessions` diretamente, não vê `password_hash`/`google_sub`/`token_hash`/`birth_date`, não faz DML em tabela base, só executa as funções; `cifrai_app` não lê nem altera `admin_*`, só insere em `user_auth_events`/`sync_batches`.
2. `UPDATE`/`DELETE`/`TRUNCATE` em `admin_audit_log` falham até como `cifrai_mig`; `verify-audit` detecta uma linha alterada (teste com o gatilho desligado numa base efêmera).
3. Função destrutiva que falha no meio não deixa ação sem auditoria nem auditoria sem ação (rollback testado).
4. Reset: projeções zeradas; reenvio dos eventos antigos (por id ou com `effective_ts` anterior) → `rejected PROGRESS_RESET`; evento novo aceito; desfazer → estado idêntico ao anterior + eventos novos (teste de propriedade); purga após 30 dias.
5. TOTP: vetores do RFC 6238; replay do mesmo código recusado; step-up expirado → `403 STEP_UP_REQUIRED`; sessão ociosa 15 min e absoluta 8 h.
6. Origem: `/admin` na origem principal → 404; cookie do app não autentica no admin e vice-versa; requisição sem `Origin` válido → 403; com Access configurado, sem JWT → 403.
7. Cabeçalhos (CSP, `X-Robots-Tag`, `no-store`) conferidos no `validate --stack`; SW do app não contém `admin/` no precache (inspeção do `sw.js` gerado).
8. Exclusão pelo usuário: sem reauth → 401; sem `confirm` → 400; com janela → login dá `ACCOUNT_PENDING_DELETION`, cancelar reativa; job executa e nenhuma linha com o `user_id` sobra fora do ledger e da auditoria; `reapply-deletions` após restore remove a conta reaparecida; E2E em 360×640.
9. Revisão do `security-reviewer` aprovada antes de ligar o perfil admin em prod.

## Segunda opinião (Gemini)

**Não obtida.** Cinco tentativas pelo MCP em 2026-12-06 (modelos `gemini-2.5-pro`, `gemini-2.5-flash` e `gemini-2.0-flash`: 404, descontinuados; `gemini-3.8-flash`: 503, alta demanda). O briefing sanitizado ficou pronto (estrutura, sem segredos, hosts, IPs nem dados pessoais). Pendência: repetir a consulta antes de mudar o status para "aceito", com foco em: custo/benefício do container separado para um mantenedor; hash encadeado vs só gatilho; brechas do reset com clientes offline; LGPD do ledger e da auditoria após a exclusão; armadilhas de `SECURITY DEFINER`.

### Segunda opinião obtida (2026-12-06, `gemini-3.8-flash`, briefing sanitizado)

Entrada para a decisão, não decisão: nada abaixo foi adotado ainda.

1. **Serviço e origem separados:** custo alto para um só mantenedor (CORS, roteamento duplo, build duplicado do Vite). Alternativa: rotas `/admin` na mesma API, protegidas na borda por Cloudflare Access ou VPN (Tailscale com mTLS).
2. **Hash encadeado:** exagero; quebra em restauração pontual e não protege contra superusuário. Alternativa: `REVOKE` + gatilho e exportação diária dos logs para armazenamento imutável (WORM).
3. **Reset com cliente offline:** o cliente apagar a fila local perde trabalho legítimo de forma irreversível. Alternativa: o servidor guarda os eventos offline recusados em arquivo, com marca `orphaned_by_reset`, permitindo conciliar se o reset for desfeito.
4. **LGPD:** auditoria com IP e payload por 5 anos fere a minimização; um ledger com UUID reidentifica após restaurar backup antigo. Alternativa: ledger com HMAC do `user_id` (segredo rotacionado) e expurgo do payload bruto da auditoria após a exclusão, mantendo só a ação abstrata (base: exercício regular de direitos, LGPD art. 7º, VI).
5. **`SECURITY DEFINER`:** exige `SET search_path = pg_catalog, pg_temp` e nada de SQL dinâmico. Alternativa: papéis limitados e Row-Level Security, sem funções DEFINER.

**Avaliação do agente principal:** os itens 1 e 5 são trade-offs reais a decidir pelo usuário (1 reduz custo operacional e perde isolamento de origem; 5 perde a atomicidade ação+auditoria na mesma transação, que o ADR hoje garante). O item 3 é um achado útil (evita perda de dados) e o item 4 é compatível com o ADR e deve ser incorporado. O item 2 é opinião: o hash só detecta adulteração por quem tem privilégio, o que o gatilho sozinho não detecta.

