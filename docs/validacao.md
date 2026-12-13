# Validação local (`pnpm validate`)

Um comando roda a pipeline da Definition of Done, para no primeiro erro e imprime um resumo por etapa com tempo.
O CI (`.github/workflows/ci.yml`, seção "CI" abaixo) chama o mesmo script, sem duplicar lógica.

## Comandos

```
pnpm validate            # rápido: qualidade + builds (sem subir stack, sem banco)
pnpm validate --stack    # + sobe um stack ISOLADO (projeto cifrai-stacktest, portas livres aleatórias), confere saúde e endpoints, derruba só ele no fim
pnpm validate --db       # + Postgres efêmero: Flyway, privilégios do cifrai_app, modelo de progresso e integração da API
pnpm validate --stack --db
```

Código de saída: `0` tudo ok; `1` alguma etapa falhou (o resumo diz qual); `2` uso incorreto/pnpm ausente.

## O que cada etapa prova

| Etapa                         | Prova                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| format:check                  | Prettier em todo o repo                                                                       |
| lint / typecheck              | ESLint e `tsc` estrito em todos os pacotes                                                    |
| test                          | Testes unitários (Vitest) de todos os pacotes                                                 |
| content:validate              | Conteúdo válido. **Hoje é placeholder** (validador real em F1-01); passa sem provar nada      |
| web build                     | `vite build` do PWA gera bundle, manifest e service worker                                    |
| docker build dev / prod       | As imagens constroem (`compose.yaml` + `compose.dev.yaml`, e só `compose.yaml`)               |
| stack up / healthy / endpoints | api, web e proxy ficam `healthy` (timeout 180 s); `/api/health`, `/api/ready` (consulta o Postgres) e `/` respondem 200 via HTTPS |
| db postgres efemero           | Sobe o Postgres 17.12 efêmero e isolado (projeto `cifrai-dbtest`, `--wait` pelo healthcheck)  |
| db flyway migrate/validate    | `migrate`, `info` e `validate`: V001+ aplicam do zero e ficam íntegras (checksums)            |
| db app-privileges             | `cifrai_app` faz DML, constraints valem e DDL é negado (`42501`); tudo com rollback           |
| db integracao da API          | `auth.integration.test.ts` e `progress.integration.test.ts`: register/login/me/logout, cookie, CSRF, rate limit, efeitos no banco e sync idempotente contra o Postgres efêmero (`RUN_DB_TESTS=1`); descartado com o banco |
| db progress-model             | Modelo de progresso: privilégios mínimos, cascade, constraints, lote `unnest + ON CONFLICT`; tudo com rollback |
| db auth-events-reason         | V023: `user_auth_events.reason` aceita `deletion_not_pending` e recusa motivos inválidos; tudo com rollback |
| db account-activity           | V025: funções de leitura do próprio histórico (só o próprio usuário, IP truncado, limite 200, EXECUTE só do cifrai_app) e tipos novos; tudo com rollback |

## Comportamentos importantes

- Docker ou `.env` ausentes: as etapas dependentes aparecem como `PULADO` com o motivo, e o resultado final avisa
  "OK, mas com etapas PULADAS" (não é validação completa). O script só confere se o `.env` existe; nunca lê nem imprime valores.
- `--stack` sobe um stack ISOLADO (projeto `cifrai-stacktest`, `compose.dev.yaml` + `infra/compose.stacktest.yaml`, sub-rede 172.31.247.0/24, portas HTTP/HTTPS livres sorteadas em 20000-39999, senhas e `SESSION_SECRET` aleatórios, volumes próprios) e sempre derruba só ele ao sair (`down -v`, trap), inclusive em falha ou Ctrl+C; não toca no stack dev nem em 80/443/8088/8443. Usa `compose.dev.yaml`
  (ainda não existe `compose.prod.yaml`).
- Currículo na imagem prod: o estágio `prod` do `api.Dockerfile` copia `packages/content/units` para `/app/content/units`
  (root, somente leitura para `node`) e define `CONTENT_DIR`; a API recusa subir sem o diretório. `compose.dev.yaml` aponta
  `CONTENT_DIR` para o bind mount `/repo/packages/content/units`. `CONTENT_EXTRA_DIRS` (só dev; a API recusa em produção) soma diretórios extras, ex.: `dev-units` (u97..u99) para o web com `VITE_DEV_FIXTURES=1`.
- Node diferente de 24: apenas avisa. pnpm é procurado em `~/.local/bin` se não estiver no PATH.
- O script nunca executa `flyway clean`, `DROP` ou `TRUNCATE` no banco do stack dev.
- `--db` **não toca no banco do stack dev**: sobe um Postgres efêmero e isolado (projeto compose `cifrai-dbtest`, `compose.yaml` + `compose.dev.yaml` + `infra/compose.dbtest.yaml`, sem porta publicada, senhas aleatórias geradas por execução, `.env` não lido), roda `migrate`, `info` e `validate` do Flyway, `db/tests/app-privileges.mjs`, `db/tests/progress-model.mjs` e os testes de integração da API (`auth` e `progress`), e sempre o remove ao final (`down -v`, trap).
- `--db` remove ao final os arquivos vazios de `apps/api/scripts` (`app-privileges.mjs`, `progress-model.mjs`) criados pelo bind mount do Docker.

## Registrando evidência no `validation_log.md`

1. Rode o comando e copie do terminal o bloco `RESUMO DA VALIDACAO` (etapas, status, tempos) e o `RESULTADO`.
2. Crie uma nova entrada `VL-XXXX` (nunca edite as antigas) com: data, tarefa, agente, ambiente (versão do Node, se
   é diferente de 24), flags usadas, comando exato, resultado por etapa e etapas `PULADAS`/não verificadas.
3. Só marque `[x]` em `task_state.md` se a entrada existir e cobrir o critério de aceite da tarefa.
   Itens fora da pipeline (UI em 360×640, teclado/leitor de tela, E2E, revisão de segurança) continuam manuais.

## Backup e restore (prova do critério do ADR-0005)
`infra/scripts/test-backup-restore.sh` sobe um Postgres efêmero isolado (projeto `cifrai-bkptest`, sem porta publicada, sub-rede 172.31.249.0/24,
senhas aleatórias, `down -v` ao final), aplica Flyway, insere dados de teste, roda `backup.sh`, restaura (`restore.sh`) em banco novo, em container
efêmero e por cima de `cifrai` (`--force-overwrite`) e compara contagens, MD5 por tabela, ACLs efetivas do `cifrai_app`, `flyway validate` e
`db/tests/app-privileges.mjs`. Com `age` no PATH testa também o caminho criptografado; sem ele imprime `NAO TESTADO`. Não faz parte de `pnpm validate`
nem do CI. Procedimentos: `docs/runbooks/backup-restore.md`.

## Deploy e rollback (prova do `compose.prod.yaml`)
`infra/scripts/test-deploy.sh` sobe um stack prod-like efêmero (projeto `cifrai-deploytest`, sub-rede 172.31.248.0/24, portas 18080/18443 só em 127.0.0.1,
senhas aleatórias, `down -v` e remoção das tags de teste ao final; não toca no stack dev nem no `.env`). Constrói api/web (target prod) como
`ghcr.io/feliperaac/cifrai-{api,web}:test-a` e `:test-b` (`SKIP_BUILD=1` reaproveita). Prova: `config -q` e `IMAGE_TAG` obrigatória; sem latest/build/bind mount de código;
`--dry-run`; deploy A, aborto do deploy B com backup falhando (migrate não roda, estado intacto), deploy B com backup e upload simulados, rollback para A (dados preservados);
healthy, `/api/ready` e `/`; `read_only`/`cap_drop`/`no-new-privileges`; etapa 9 do backup agendado (`systemd-analyze verify` e `backup.sh` com o ambiente do unit).
Com `age` no PATH testa o caminho criptografado; sem ele imprime `NAO TESTADO`. Não faz parte de `pnpm validate` nem do CI. Procedimentos: `docs/runbooks/deploy.md` e `docs/runbooks/backup-agendado.md`.

## CI (GitHub Actions)

Workflow: `.github/workflows/ci.yml`. Dispara em push e pull_request para `main` e manualmente (`workflow_dispatch`).
Fuso dos jobs: `TZ=America/Rio_Branco`; o cron do Actions seria UTC (não há `schedule` hoje).

- **Job `validate`**: Node 24, pnpm 12.21.0 (via corepack 0.36.0, como nos Dockerfiles), `pnpm install --frozen-lockfile`,
  `.env` efêmero copiado de `.env.example` (só valores dummy; nenhum secret do repositório) e `pnpm validate`.
  Roda format:check, lint, typecheck, test, content:validate, web build e docker build dev/prod.
- **Job `images`** (depois de `validate`, matriz `api` e `web`): build do target `prod`. Só em **push na `main`** publica no GHCR:
  `ghcr.io/feliperaac/cifrai-api` e `ghcr.io/feliperaac/cifrai-web`. Em pull_request só constrói, não publica.
- **Job `db`** (em paralelo a `validate`; `images` depende dos dois): roda `pnpm validate --db` (que também repete as etapas básicas), ou seja, Postgres 17.12 efêmero via compose, Flyway, privilégios do `cifrai_app`, modelo de progresso e integração da API. O `.env` do CI também vem de `.env.example` (valores dummy).
- **Não roda no CI**: `--stack` (subir o stack e checar endpoints) nem `infra/scripts/test-backup-restore.sh`; rode localmente/na VM antes de promover e registre no `validation_log.md`. `content:validate` ainda é placeholder.
- **Ver o resultado**: aba Actions do repositório, run "CI"; o bloco `RESUMO DA VALIDACAO` aparece no log do passo `pnpm validate`.
- **Tag da imagem**: `git SHA completo do commit` (ex.: `ghcr.io/feliperaac/cifrai-api:<40 caracteres>`), sem `latest`.
  Build uma vez, promove a mesma imagem: dev e prod usam a mesma tag, mudando só variáveis de ambiente. Para implantar:
  `infra/scripts/deploy.sh <ENV> git-<SHA>` (ver `docs/runbooks/deploy.md`).
- Configuração no GitHub: ver o relatório da F0-09 (Settings > Actions > Workflow permissions e visibilidade do pacote GHCR).
