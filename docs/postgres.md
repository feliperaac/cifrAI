# PostgreSQL 17: regras

> Movido do `CLAUDE.md` (seção 6) para poupar contexto. Leia antes de mexer em `db/`, `infra/postgres/` ou em SQL da API (agente `postgres-db`: sempre).

- Três papéis (ADR-0005): `cifrai_admin` (bootstrap, nunca usado pela app), `cifrai_mig` (dono do schema `cifrai`, só Flyway e `backup.sh`) e `cifrai_app` (DML mínimo, usado pela API). Nunca superusuário na aplicação.
- **Sempre parâmetros `$n`** (`pg`). Proibido concatenar SQL com dado de usuário. Nada de `SELECT *`.
- Tipos: `boolean`, `uuid` (`gen_random_uuid()`), `bytea` para hashes, `timestamptz` gravado em UTC, `integer`/`bigint` para contadores. Chave primária = `GENERATED ALWAYS AS IDENTITY` ou `uuid` quando exposta.
- Payload de evento: `text NOT NULL` com `CHECK (payload IS JSON OBJECT)` e limite de tamanho (não `jsonb`: grava-se a string canônica que foi hasheada).
- Constraints **nomeadas** (`pk_`, `uq_`, `fk_`, `ck_`, `ix_`); a API classifica erros por `err.constraint`. Índice em toda FK usada em join.
- `INSERT ... ON CONFLICT (alvo) DO ...` sempre com **alvo explícito** (outras UNIQUE devem estourar `23505`).
- `''` não é NULL aqui: campos obrigatórios têm `CHECK (col <> '')` e a API continua normalizando no Zod.
- Parsers do `pg`: `bigint` (tipo 20) vira `number` com guarda `Number.isSafeInteger`; `date` (1082) vira string `YYYY-MM-DD`. Nunca `BigInt` nem `numeric` para XP/contadores.
- Erros por **SQLSTATE**: `23505`; `40P01`, `40001`, `55P03`, `57014` → 503 `DB_BUSY`; classe `08`, `57P01-03`, `53300` e falha de conexão → 503 `DB_UNAVAILABLE`. Pool único por processo, com `pool.on('error')`; healthcheck com `SELECT 1`.
- Paginação com `LIMIT $1 OFFSET $2` e ordenação estável (desempate por chave única).
- Migrações são **imutáveis depois de aplicadas em prod** (até o primeiro deploy foram reescritas do zero) e compatíveis com a versão anterior da API (expandir → migrar → contrair). DDL é transacional; `CREATE INDEX CONCURRENTLY` exige `executeInTransaction=false`.
- **Backup (`infra/scripts/backup.sh`) antes de migrar em prod**, com cópia criptografada fora da VM. Restore: `docs/runbooks/backup-restore.md`.
- Os papéis e o schema nascem em `infra/postgres/init/01-roles.sh`, **só em volume vazio**; mudar senha depois = `ALTER ROLE` (`docs/runbooks/troca-senha-papeis.md`). Com `INIT_ENV=production` o init recusa senhas placeholder.
- O Postgres **entra no compose** (serviço `postgres`, rede interna, sem porta publicada em prod; em dev só `127.0.0.1`).
