# Runbook: backup e restore do PostgreSQL

Escopo: banco `cifrai` do serviço `postgres` do Compose (ADR-0005). Scripts: `infra/scripts/backup.sh`, `infra/scripts/restore.sh`;
prova automatizada: `infra/scripts/test-backup-restore.sh`. Execute sempre a partir da raiz do repositório, com o `.env` presente.

> **O backup local NÃO substitui a cópia fora da VM.** O dump fica no mesmo disco do banco; perdendo a VM, perde-se tudo.
> O dump contém e-mail e hash de senha (LGPD): criptografe (`age`) e envie para fora com `BACKUP_UPLOAD_CMD`.
> Sem PITR no MVP: o ponto de recuperação é o último dump (RPO = intervalo entre backups).

## 1. Preparar (uma vez)
```
# FORA da VM (seu notebook/estação), nunca na VM do banco:
age-keygen -o cifrai-backup.key            # CHAVE PRIVADA: guarde no cofre de senhas; chmod 600; nunca copie para a VM
age-keygen -y cifrai-backup.key            # imprime a chave PÚBLICA age1...: é o BACKUP_AGE_RECIPIENT
# Na VM: instale só o binário (sudo apt install age) e guarde APENAS a chave pública (age1...).
```
A chave privada só é necessária para restaurar (`BACKUP_AGE_IDENTITY`), e isso é feito trazendo o `.age` para onde ela está
(ou copiando a chave temporariamente, apagando-a depois). Quem invadir a VM com só a chave pública não lê os backups.
Verificação na VM: `age --version` responde, a chave pública começa com `age1` e `ls ~/*.key` não encontra a privada.
Sem a chave privada o backup criptografado é irrecuperável.

## 2. Fazer backup
```
BACKUP_AGE_RECIPIENT=age1... BACKUP_KEEP_DAYS=14 \
BACKUP_UPLOAD_CMD='rclone copyto "$BACKUP_FILE" remoto:cifrai/$(basename "$BACKUP_FILE") && rclone copyto "$BACKUP_SHA256_FILE" remoto:cifrai/$(basename "$BACKUP_SHA256_FILE")' \
infra/scripts/backup.sh
```
O script **exige criptografia por padrão** (`BACKUP_REQUIRE_ENCRYPTION=1`): sem `BACKUP_AGE_RECIPIENT` ele falha. Gravar em claro só com
`BACKUP_REQUIRE_ENCRYPTION=0` explícito (testes/descarte; nunca em prod). O script usa `pg_dump -Fc --no-large-objects` (a app não usa large objects; ver `infra/postgres/init/lib/lo-hardening.sql`) como `cifrai_mig` (dono do schema: lê tudo, sem superusuário; conexão por socket no container, sem senha na linha de comando),
confere com `pg_restore --list`, criptografa, grava `cifrai-<UTC>.dump.age` (600) em `./backups` (700, ignorado pelo git), gera `.sha256`,
aplica retenção (só depois do sucesso) e chama o hook de envio. Antes de **toda migração em prod**, rode-o.

Verificação: a última linha impressa é o caminho do arquivo; `cd backups && sha256sum -c cifrai-*.dump.age.sha256` dá `OK`;
confirme a cópia fora da VM (`rclone ls remoto:cifrai`). Agendamento: unit/timer systemd em `infra/systemd/` (ver `backup-agendado.md`).

**Âncora da auditoria (ADR-0007).** Com o admin em uso, o `backup.sh` também grava `cifrai-<UTC>.dump.audit-anchor` (`chain_seq` e `row_hash` do último elo de `admin_audit_log`, lidos antes do dump; não é segredo). Envie junto ao dump (`BACKUP_ANCHOR_FILE` no `BACKUP_UPLOAD_CMD`), de preferência a um local que quem escreve no banco não alcance (WORM/versionado). Em qualquer ambiente (padrão `BACKUP_REQUIRE_OFFSITE=1`, sem depender de `INIT_ENV`, que o cron/systemd não exporta) o `backup.sh` **falha** sem `BACKUP_UPLOAD_CMD` ou se o comando não citar `BACKUP_ANCHOR_FILE`; `BACKUP_REQUIRE_OFFSITE=0` é a exceção explícita (só dev/testes; só avisa). Após restaurar: `infra/scripts/verify-audit-anchor.sh <arquivo>` e `verify-audit` da CLI (`docs/runbooks/admin-deploy.md`, seção Restore). Ainda NÃO exercitado com banco real (só `bash -n`).

## 3. Restaurar (teste periódico: faça pelo menos mensalmente)
Padrão seguro: Postgres descartável (container próprio, `--network none`, sem porta, removido ao final). Não mexe no stack.
```
BACKUP_AGE_IDENTITY=~/cifrai-backup.key infra/scripts/restore.sh backups/cifrai-<UTC>.dump.age
```
Verificação: `SHA-256 confere`, `restore concluido` e a lista de contagens por tabela, que deve bater com a produção naquele instante.
Alternativa dentro do stack, em banco **novo** (nome diferente de `cifrai`; o app não é afetado, mas o `CONNECT` do `cifrai_app` é concedido ao novo banco, então remova-o depois):
```
infra/scripts/restore.sh <dump> --target-db cifrai_restore_teste
docker compose exec -T postgres psql -U cifrai_admin -d postgres -c 'DROP DATABASE cifrai_restore_teste'
```

## 4. Desastre: substituir o banco `cifrai`
Pré-condição: volume `pg_data` novo/vazio (o `init` cria papéis, banco `cifrai` vazio e schema) **ou** banco atual comprometido.
```
docker compose stop api                      # a API não pode estar escrevendo
docker compose up -d --wait postgres
BACKUP_AGE_IDENTITY=~/cifrai-backup.key infra/scripts/restore.sh <dump> --target-db cifrai --force-overwrite
#   pede para digitar "cifrai"; em automação: --confirm cifrai
docker compose --profile migrate run --rm migrate validate
docker compose up -d api
```
O restore roda como `cifrai_mig` com `--single-transaction --exit-on-error` (falhou = nada aplicado; o banco parcial é removido).
**GRANTs:** não precisam de passo manual. Os `GRANT` de tabela/sequence e os `ALTER DEFAULT PRIVILEGES FOR ROLE cifrai_mig` vêm no dump
(ACLs) e o dono volta a ser `cifrai_mig`. O que o dump não carrega o `restore.sh` reaplica: `CONNECT` do `cifrai_app`, `REVOKE ... FROM PUBLIC`
e o `search_path` do `cifrai_mig` no banco. Os papéis e suas senhas não estão no dump: vêm do `init` (volume novo) com as senhas do `.env`.

Verificação (cada comando deve passar):
```
docker compose --profile migrate run --rm migrate validate        # "Successfully validated 10 migrations"
docker compose run --rm --no-deps -e PGHOST=postgres -e PGPORT=5432 -e PGUSER=cifrai_app -e PGDATABASE=cifrai \
  -e PGPASSWORD="$(grep '^PG_APP_PASSWORD=' .env | cut -d= -f2-)" \
  -v "$PWD/db/tests/app-privileges.mjs:/app/scripts/app-privileges.mjs:ro" api node scripts/app-privileges.mjs
curl -fsS https://<dominio>/api/ready                              # {"status":"ready"}
```
(o `grep` do `.env` acima expõe a senha só ao processo do comando; não ecoe.)

## Rollback do restore
O restore forçado apaga o banco anterior. Se houver dúvida, **antes** rode `backup.sh` do estado atual. Se o restore falhar, o banco `cifrai` fica ausente:
repita com outro dump ou restaure o backup feito antes.

## O que foi testado de verdade
`infra/scripts/test-backup-restore.sh` (Postgres 17.12 efêmero, projeto `cifrai-bkptest`, sem porta publicada, `down -v` ao final):
Flyway do zero; 50 users, 1000 progress_events, 200 lesson_progress; backup em claro e com `age` (binário do Alpine 3.22, age 1.2.1);
restore em banco novo, em container efêmero e `--force-overwrite` sobre `cifrai` após corromper dados; contagens, MD5 por tabela, ACLs
efetivas do `cifrai_app` e default privileges idênticos; `flyway validate` e `db/tests/app-privileges.mjs` verdes no banco restaurado; recusas (sem
`--force-overwrite`, confirmação errada, banco existente, `.age` sem identidade, `REQUIRE_ENCRYPTION=1` sem chave); permissões 700/600; retenção; hook de envio.
**Não testado:** `BACKUP_UPLOAD_CMD` com destino remoto real (só `cp` local); cron; restore do dump de **produção** (não existe prod);
restore sobre o stack dev real; dumps grandes (tempo/espaço); `age` instalado via apt no host (usado um shim que executa o binário em container).

## Large objects (hardening)
A app não usa large objects; `EXECUTE` de `lo_create`/`lo_creat`/`lo_from_bytea`/`lo_put`/`lo_import` é revogado de `PUBLIC` (`infra/postgres/init/lib/lo-hardening.sql`),
e o dump usa `--no-large-objects`. `pg_proc` não vai no dump, então o `restore.sh` reaplica o SQL no banco restaurado. Em volume **anterior** a essa mudança
(o `init` só roda em volume vazio) rode uma vez, e em todo deploy se quiser garantir: `infra/scripts/harden-postgres.sh` (idempotente, papel `cifrai_admin`).
Não é migração Flyway (V011) porque as funções pertencem ao superusuário de bootstrap e `cifrai_mig` não pode revogá-las.
