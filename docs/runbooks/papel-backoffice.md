# Runbook: papel `cifrai_backoffice` (ADR-0007)

Papel do back-office (suíte de administração). Lê **só** as views `admin_v_*` e executa as funções `bo_*` (`SECURITY DEFINER`, V016); nunca recebe `GRANT` em tabela base. Nunca use `cifrai_admin`/`cifrai_mig` no processo admin.

## Volume novo
O `infra/postgres/init/01-roles.sh` cria o papel se `PG_BACKOFFICE_PASSWORD` estiver definida no `.env` (vazia = pula e avisa). Em `INIT_ENV=production` placeholder `CHANGE_ME*`/`dev_*` é recusado.

## Banco existente (init não roda de novo)
Ordem: 1) backup (`infra/scripts/backup.sh`), 2) migrações V012+ (`docker compose --profile migrate run --rm migrate migrate`), 3) criar o papel:
```
export PG_BACKOFFICE_PASSWORD="$(openssl rand -hex 24)"
infra/scripts/add-backoffice-role.sh        # CIFRAI_COMPOSE='docker compose -f compose.yaml -f compose.dev.yaml' em dev
# guarde o valor no .env (editor, sem echo) e: unset PG_BACKOFFICE_PASSWORD
```
O script é idempotente (cria ou faz `ALTER ROLE`, reaplica `search_path`/timeouts, os `GRANT SELECT` nas views e os `GRANT EXECUTE` nas funções `bo_*` via `infra/postgres/init/lib/backoffice-grants.sql`). A senha vai por ambiente + `\getenv`, nunca em argv. Rodar de novo após uma migração que crie views `admin_v_*` ou funções `bo_*` novas (a migração só concede se o papel já existia).

## Troca de senha
`ALTER ROLE cifrai_backoffice` como no `docs/runbooks/troca-senha-papeis.md`, ou rode o script de novo com a senha nova; depois reinicie o processo admin.

## Verificação
`pnpm validate --db` (etapa `db admin-privileges`). Manual: `\dp cifrai.admin_v_users` mostra `cifrai_backoffice=r/cifrai_mig`; `SELECT has_table_privilege('cifrai_backoffice','cifrai.users','SELECT')` retorna `f`.
