# Runbook: upgrade de versão major do PostgreSQL (ex.: 17 -> 18)

Patch (17.12 -> 17.x) é só trocar a tag fixa em `compose.yaml` e `docker compose up -d postgres` (o volume é compatível); faça `backup.sh` antes.
Major exige dump/restore ou `pg_upgrade`: o diretório de dados não é compatível entre majors. **Este runbook NÃO foi testado de verdade** (só o
restore de dump em 17.12 foi; ver `backup-restore.md`). Ensaie numa cópia antes de usar em prod.

## Antes de tudo
1. Leia as notas de versão do novo major e da imagem oficial (a partir do 18 o `PGDATA` e o ponto de montagem do volume mudaram; ajuste o `volumes:` conforme a documentação da imagem).
2. Mantenha `POSTGRES_INITDB_ARGS` igual (`--locale-provider=builtin --builtin-locale=C.UTF-8 --encoding=UTF8`): o dump restaura em qualquer locale, mas o `pg_upgrade` exige compatibilidade.
3. Janela de indisponibilidade combinada (a API para durante a troca).

## Caminho A (recomendado): dump/restore para volume novo
```
infra/scripts/backup.sh                       # com BACKUP_AGE_RECIPIENT e envio para fora da VM (ver backup-restore.md)
docker compose stop api                       # congela as escritas
infra/scripts/backup.sh                       # backup FINAL, já sem escritas; anote o caminho
```
1. Em `compose.yaml`: troque a imagem (`postgres:18.x-alpine`) **e** o nome do volume (`pg_data` -> `pg_data_pg18`, também em `volumes:` no fim). O volume antigo fica intacto: é o rollback.
2. `docker compose up -d --wait postgres` (volume vazio: o `init` cria papéis, banco e schema com as senhas do `.env`). Verifique: `docker compose exec -T postgres psql -U cifrai_admin -d postgres -Atc 'select version()'`.
3. `BACKUP_AGE_IDENTITY=... infra/scripts/restore.sh <backup final> --target-db cifrai --force-overwrite --confirm cifrai`
4. `docker compose --profile migrate run --rm migrate validate` e `app-privileges.mjs` (comandos em `backup-restore.md`, seção 4).
5. `docker compose up -d api` e `curl -fsS https://<dominio>/api/ready`.
6. Mantenha o volume antigo por alguns dias; depois `docker volume rm cifrai_pg_data`.

**Rollback:** `docker compose stop api postgres`; `git checkout compose.yaml` (volta imagem e volume antigos); `docker compose up -d postgres api`.
Dados escritos depois do passo 5 no banco novo **não** voltam: o rollback só é limpo se feito antes de liberar a API (ou aceite a perda/refaça dump do novo e restaure no antigo, que exige o mesmo major).

## Caminho B (alternativa): `pg_upgrade`
Rápido para bancos grandes (`--link`), mas mais delicado: precisa de binários dos dois majors (ex.: imagem `tianon/postgres-upgrade:17-to-18`, fixe a tag e avalie a procedência)
operando sobre uma **cópia** do volume (`docker run --rm -v pg_data:/from -v pg_data_pg18:/to alpine cp -a ...`), depois `ANALYZE` (`vacuumdb --all --analyze-in-stages`).
Rollback: o volume original permanece intacto se você usou cópia (nunca `--link` sobre o volume único sem backup). Para o tamanho esperado do CifrAI, o caminho A basta.

## Verificação final
`docker compose ps` com `postgres` e `api` `healthy`; `select version()` no major novo; `flyway validate` ok; `app-privileges.mjs` ok; contagens por tabela batem com as do `restore.sh`.
