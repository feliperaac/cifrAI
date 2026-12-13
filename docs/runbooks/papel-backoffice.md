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

## Papel `cifrai_backoffice_ops` (A2, V021; só CLI na VM)
O `cifrai_backoffice` (API e agendador) **não** tem EXECUTE em `bo_account_create`, `bo_account_activate`, `bo_admin_reset_totp`, `bo_deletion_ledger_match`, `bo_reapply_deletion`, `bo_audit_verify`; só o `cifrai_backoffice_ops` as tem. A senha `PG_BACKOFFICE_OPS_PASSWORD` vive **só no shell da VM** (nunca no `.env` do serviço `api`, nunca no `compose.yaml`).
```
export PG_BACKOFFICE_OPS_PASSWORD="$(openssl rand -hex 24)"   # guarde no gerenciador de senhas
INIT_ENV=production infra/scripts/add-backoffice-ops-role.sh   # idempotente; CIFRAI_COMPOSE como no add-backoffice-role.sh
# rode o CLI (admin-bootstrap.md) neste mesmo shell e depois: unset PG_BACKOFFICE_OPS_PASSWORD
```
**Ordem (qualquer uma serve, desde que feche com os GRANTs):** (a) criar o papel ops antes da V021: a migração concede; (b) migrar V021 antes: rode `add-backoffice-ops-role.sh` depois (concede as 6). Em ambos os casos, `add-backoffice-role.sh` pode rodar a qualquer momento: `lib/backoffice-grants.sql` exclui as 6 funções e as revoga do `cifrai_backoffice`. Conferir: `SELECT has_function_privilege('cifrai_backoffice_ops','cifrai.bo_audit_verify(text)','EXECUTE')` = `t` e o mesmo para `cifrai_backoffice` = `f`. Trocar a senha: rode o script de novo.
