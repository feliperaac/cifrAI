# ADR-0005: PostgreSQL em container no lugar do Oracle 19c

Status: aceito (implementado na branch `feat/postgres`; aguarda merge). Aceite do usuário: confirmado em 2026-12-05
Data: 2026-12-05
Substitui parcialmente: ADR-0001 (banco, driver, Flyway/Oracle, D4), ADR-0002 (modelo Oracle) e ADR-0004 (seção "Dados e Oracle"). O texto antigo fica como histórico.
Ponto de retorno: tag git `oracle-final` (commit `5fb4967`).

## Contexto

O ADR-0001 fixou Oracle 19c externo com `node-oracledb` thin e Flyway. Na prática: o Oracle fica fora do Compose (o stack depende de um serviço manual e intermitente), o CI não consegue testar migrações nem integração, o modo thin tem limites (`batchErrors` sem `errorNum`), o DDL com commit implícito obrigou a regra "um DDL por arquivo" e não há tipos boolean/uuid nativos. Não existe produção nem dados reais a preservar.

## Decisão

- **Banco:** PostgreSQL 17, tag de patch fixa (`17.x-alpine`), serviço do Compose com volume nomeado, healthcheck e rede interna. Sem porta publicada em prod; em dev só `127.0.0.1`. `POSTGRES_INITDB_ARGS="--locale-provider=builtin --builtin-locale=C.UTF-8"` (independe da libc do Alpine).
- **Driver:** `pg` (node-postgres), um pool por processo, `pool.on('error')` obrigatório, `connectionTimeoutMillis`, `keepAlive`. Mantém-se a interface `Database` e os repositórios atuais; sem ORM nem abstração "portável" (SQL específico do Postgres é aceito). A portabilidade real vem dos testes de integração contra banco real.
- **Migrações:** Flyway (imagem fixa), reescritas do zero a partir de `V001`, por nunca ter havido implantação com dados. A imutabilidade volta a valer estritamente a partir do primeiro deploy em prod. DDL transacional: "um DDL por arquivo" passa a ser opcional. `CREATE INDEX CONCURRENTLY` exige `executeInTransaction=false`.
- **Papéis:** `cifrai_admin` (bootstrap, nunca usado pela app), `cifrai_mig` (dono do schema `cifrai`, só Flyway) e `cifrai_app` (DML mínimo via `ALTER DEFAULT PRIVILEGES FOR ROLE cifrai_mig IN SCHEMA cifrai`). `REVOKE ALL ON DATABASE ... FROM PUBLIC`; `search_path`, `timezone='UTC'`, `statement_timeout`, `lock_timeout` e `idle_in_transaction_session_timeout` fixados por `ALTER ROLE`. Os papéis nascem em `docker-entrypoint-initdb.d` (só em volume vazio).
- **Tipos:** `uuid` (`gen_random_uuid()`), `boolean`, `timestamptz` (UTC), `bytea` para hashes, `integer`/`bigint` para contadores.
  - **Payload do log de eventos:** `text NOT NULL CHECK (payload IS JSON OBJECT)` com limite de tamanho, e não `jsonb`. Grava-se exatamente a string canônica que foi hasheada (o ADR-0002 depende de payload e hash estáveis); `jsonb` reordena chaves e recusa `\u0000`.
  - **bigint:** parser `20` converte para `number` com guarda `Number.isSafeInteger` (erro em vez de perda silenciosa); nunca `BigInt`, nunca `numeric` para XP/contadores.
  - **date:** parser `1082` devolve string `YYYY-MM-DD`.
- **SQL:** `MERGE` → `INSERT ... ON CONFLICT (alvo) DO UPDATE/NOTHING` (sempre com alvo explícito, para outras UNIQUE estourarem 23505). `executeMany`/`batchErrors` → `INSERT ... SELECT FROM unnest($1::uuid[], ...) ON CONFLICT (id) DO NOTHING RETURNING id`; ids ausentes do `RETURNING` são reconsultados e reclassificados (rede de segurança para corrida entre usuários). Chaves ordenadas antes do upsert em lote.
- **Erros:** `23505` (por `err.constraint`); `40P01`, `40001`, `55P03`, `57014` → 503 `DB_BUSY` com Retry-After; classes `08`, `57P01-03`, `53300` e falhas de conexão/timeout do pool → 503 `DB_UNAVAILABLE`.
- **Backup:** `pg_dump -Fc` por script, obrigatório antes do `migrate` em prod, com cópia **fora da VM e criptografada** (há e-mail e hash de senha: LGPD) e teste de restore periódico. Sem PITR no MVP (registrado como limitação).

## Armadilhas do mapeamento Oracle → PostgreSQL

`''` deixa de ser NULL (manter a normalização no Zod e revisar `NVL`/`IS NULL`); uuid volta minúsculo com hífens (normalizar em comparações, fixtures e na ordem canônica; a ordem bytewise do `uuid` coincide com a do RAW); `timestamptz` tem microssegundos e o JS milissegundos (desempate por `serverSeq`); nomes de coluna passam a snake_case minúsculo.

## Consequências

+ Stack autocontido (`compose up`), CI testa migrações, privilégios e integração de verdade, DDL transacional, menos adaptação (sem `Buffer`/RAW, sem 0/1).
- Deixamos de usar o Oracle já disponível (custo zero) e passamos a operar o Postgres (backup, upgrade de major via `pg_upgrade` ou dump/restore, volume na VM).
- Reescrita dos repositórios (maior risco: sync idempotente) e dos testes.

Perguntas obrigatórias: custo de reverter baixo hoje e crescente com dados em prod; compose dev/prod iguais, com volume nomeado; APK/Capacitor sem impacto; LGPD exige backups criptografados e fora da VM.

## Segunda opinião

`gemini-architect` (consulta ao Gemini, registrada em `validation_log.md`): aprovou com ajustes, todos incorporados (payload em `text`, parsers de bigint/date, `ON CONFLICT` com alvo, `pool.on('error')`, timeouts, `FOR ROLE`, backup fora da VM). Descartados: "clock skew sem proteção" (coberto no ADR-0002 §3) e "OOM em cartões" (não ligado à troca).

## Critérios de aceite

Flyway do zero e `validate` OK; teste de privilégios de `cifrai_app` (sem DDL, DML só no schema `cifrai`); concorrência do mesmo `eventId` vindo de dois usuários; payload com `\u0000` → 400 (não 500); sync idempotente (reenvio ×3 = mesmas linhas e XP); restore de `pg_dump -Fc` em volume limpo; CI com service container do Postgres verde; `pnpm validate --stack --db` verde.

## Runbooks

Escritos na etapa 5, em `docs/runbooks/`: `upgrade-major-postgres.md`, `backup-restore.md`, `troca-senha-papeis.md`.

## Etapas

0 ADR e aceite; 1 compose + init de papéis (`devops-infra`); 2 migrações V001+ e testes de privilégios (`oracle-db`, a renomear `postgres-db`); 3 API (`backend-api`); 4 integração e concorrência (`qa-validator`); 5 `validate.sh`, CI, backup e runbooks (`devops-infra`); 6 revisão de segurança; 7 documentação; 8 limpeza (agente, seção 6 do CLAUDE.md, `oracledb`, `db/admin`) e desligar o Oracle por último.

## Implementação

Etapas 0 a 6 concluídas na branch `feat/postgres` (evidências: VL-0041 a VL-0045 em `validation_log.md`). O que mudou em relação ao plano acima:

- **Imagens:** `postgres:17.12-alpine` e `flyway/flyway:13.12.2-alpine` no `compose.yaml`; serviço `migrate` com `FLYWAY_URL=jdbc:postgresql://postgres:5432/cifrai` como `cifrai_mig`. Migrações reescritas como `db/migrations/V001..V010` (consolidadas por tabela); as antigas ficam em `db/legacy-oracle/` até a etapa 8.
- **V011 descartada:** as funções `lo_*` pertencem a `cifrai_admin` e `cifrai_mig` não pode revogá-las; o `REVOKE ... FROM PUBLIC` de large objects vive em `infra/postgres/init/lib/lo-hardening.sql` (aplicado no init a `template1` e `cifrai`) e em `infra/scripts/harden-postgres.sh` (bancos já existentes).
- **Init de papéis:** as senhas chegam ao `psql` por `\getenv` (fora do argv) e `INIT_ENV=production` recusa placeholders (`CHANGE_ME*`/`dev_*`) e senhas vazias.
- **Backup:** `infra/scripts/backup.sh` usa `pg_dump -Fc --no-large-objects --exclude-schema=pg_catalog`, como `cifrai_mig`; **encriptação obrigatória por padrão** (`age`; `BACKUP_REQUIRE_ENCRYPTION=0` explícito para testes) e hook `BACKUP_UPLOAD_CMD` para cópia fora da VM. `restore.sh` restaura em Postgres efêmero, banco novo ou sobre `cifrai` (`--force-overwrite`). Prova: `infra/scripts/test-backup-restore.sh`.
- **Validação:** `pnpm validate --db` passou a subir um **Postgres efêmero e isolado** (projeto `cifrai-dbtest`, `infra/compose.dbtest.yaml`, sem porta publicada, senhas aleatórias, `down -v` ao final) em vez de usar o banco do stack dev; o CI ganhou o job `db`. Ver `docs/validacao.md`.
- **Revisão de segurança (etapa 6):** achados corrigidos no init, no hardening e nos scripts de backup (ver VL-0045).
- **Documentação (etapa 7):** `CLAUDE.md` (seção 6 reescrita), agente `oracle-db` renomeado para `postgres-db`, `AGENTS.md`, `README.md`, `docs/validacao.md`, `db/README.md` e notas de substituição parcial nos ADR-0001, 0002 e 0004.
- **Pendente:** etapa 4 (multi-processo e carga) e etapa 8 (limpeza: `db/legacy-oracle`, `db/admin`, `oracledb` e desligar o Oracle por último); aceite formal do usuário.
