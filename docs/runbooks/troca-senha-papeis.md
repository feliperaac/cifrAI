# Runbook: troca de senha dos papéis (`cifrai_mig`, `cifrai_app`, `cifrai_admin`)

O `init` (`infra/postgres/init/01-roles.sh`) só roda em **volume vazio**: mudar `PG_*_PASSWORD`/`POSTGRES_PASSWORD` no `.env` **não** altera a senha
do banco existente. A troca é `ALTER ROLE` no banco + atualizar o `.env` + reiniciar quem usa a senha. Ordem importa para evitar indisponibilidade.

Ao longo do runbook, a senha nova vem de `openssl rand -hex 24` e **nunca** é escrita em argv nem no histórico: o `psql` a recebe por variável e stdin.
`.env` com `chmod 600`. Nunca cole a senha no chat/PR. Se a senha vazou, trate como incidente (revogue e investigue).

## cifrai_app (usado pela API): sem downtime perceptível
```
NOVA="$(openssl rand -hex 24)"
printf '%s' "ALTER ROLE cifrai_app PASSWORD :'pw'" | docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -v pw="$NOVA" -U cifrai_admin -d postgres
# 1) edite PG_APP_PASSWORD no .env para o valor de $NOVA (editor, sem echo)
docker compose up -d --no-deps --force-recreate api     # a API recria o pool com a senha nova (~segundos)
unset NOVA
```
O `ALTER ROLE` não derruba conexões abertas: o pool antigo segue funcionando até o recreate; só novas conexões exigem a senha nova.
Verificação: `docker compose ps api` fica `healthy`; `curl -fsS https://<dominio>/api/ready` responde `ready`; nos logs da API não há `password authentication failed`.
Para invalidar de imediato sessões com a senha antiga: `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'cifrai_app';` (a API reconecta).

## cifrai_mig (só Flyway e `backup.sh`): sem impacto na API
```
NOVA="$(openssl rand -hex 24)"
printf '%s' "ALTER ROLE cifrai_mig PASSWORD :'pw'" | docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -v pw="$NOVA" -U cifrai_admin -d postgres
# edite PG_MIG_PASSWORD no .env; unset NOVA
docker compose --profile migrate run --rm migrate validate     # "Successfully validated ..." prova a senha nova
```
O `backup.sh` usa o socket do container (sem senha) e não é afetado.

## cifrai_admin (bootstrap; a app nunca usa)
```
NOVA="$(openssl rand -hex 24)"
printf '%s' "ALTER ROLE cifrai_admin PASSWORD :'pw'" | docker compose exec -T postgres psql -X -v ON_ERROR_STOP=1 -v pw="$NOVA" -U cifrai_admin -d postgres
# edite POSTGRES_PASSWORD no .env; unset NOVA
docker compose up -d --no-deps --force-recreate postgres       # só para o env do container refletir o .env (o healthcheck usa TCP local e não depende da senha)
```
Verificação: `docker compose ps postgres` `healthy`. O `restore.sh` e os comandos acima usam o socket local e não pedem a senha.

## Pegadinhas
- Conexões de dentro do container do postgres por `127.0.0.1` ou socket são `trust` (pg_hba padrão da imagem); só conexões pela rede (`-h postgres`) exigem senha. Teste a senha sempre pela rede.
- Recriar o container `postgres` **não** reaplica senhas (volume já inicializado). Só um volume novo relê o `.env`.
- `docker compose` lê o `.env` ao criar o container: depois de editá-lo, recrie os serviços que o usam (`--force-recreate`).
- Restore de dump não carrega senhas de papéis (ver `backup-restore.md`); após restore em volume novo valem as senhas do `.env` do momento do `init`.

## O que foi testado de verdade
Num Postgres 17.12 efêmero (`cifrai-bkptest`): `ALTER ROLE cifrai_app PASSWORD :'pw'` via `psql -v` por stdin; depois, conexão pela rede (`-h postgres`) com a senha nova OK e com a antiga
`FATAL: password authentication failed`. Também verificado que conexão por `127.0.0.1` dentro do container é `trust` (por isso o teste vai pela rede).
**Não testado:** recreate da API com senha nova no stack real; `cifrai_mig` e `cifrai_admin` (mesmo `ALTER ROLE`, não exercitados separadamente); `pg_terminate_backend`;
nenhum Docker secret (o projeto usa `.env`).
