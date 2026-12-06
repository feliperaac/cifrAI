# Runbook: deploy e rollback (Compose na VM)

Scripts: `infra/scripts/deploy.sh`, `rollback.sh` (biblioteca em `infra/scripts/lib/deploy-lib.sh`); prova: `infra/scripts/test-deploy.sh`.
Compose de produção: `compose.yaml` + `compose.prod.yaml`. A VM de produção ainda não existe; o fluxo foi provado num stack efêmero (ver `docs/validacao.md`).

## Pré-requisitos na VM
- Docker + Compose; checkout do repositório (`/opt/cifrai`) **no commit da tag** (as migrations, o Caddyfile e o init do Postgres vêm do checkout; o `deploy.sh` recusa `git-<sha>` diferente do `HEAD`).
- `.env` com `chmod 600` (o `deploy.sh` recusa em prod se não for 600/400), a partir de `.env.example`: senhas fortes (`openssl rand -base64 24`), `SESSION_SECRET`, `SITE_ADDRESS`, `DEFAULT_SNI`, `TRUSTED_EDGE_PROXIES`, `APP_ORIGINS`. Em prod `compose.prod.yaml` força `INIT_ENV=production` (o init recusa senhas `CHANGE_ME*`/`dev_*` na criação do volume).
- Login no GHCR se o pacote for privado (`docker login ghcr.io`).
- Backup configurado: `BACKUP_AGE_RECIPIENT` (obrigatório) no ambiente do deploy; recomendado o timer (`backup-agendado.md`).

## TLS e domínio
`TLS_MODE` (Caddyfile) define o modo: `internal` (padrão, CA interna do Caddy) ou um e-mail para certificado automático.
- **Hoje (atrás do túnel Cloudflare):** manter `internal`. O túnel termina o TLS público na borda e fala com a VM do proxy, que alcança o Caddy por HTTPS com o certificado interno;
  o desafio ACME público (HTTP-01/TLS-ALPN) não chega ao Caddy por esse caminho e falharia. Por isso não removi `tls internal` do prod.
- **Exposição direta** (DNS do domínio apontando para a VM, 80/443 abertas): `SITE_ADDRESS=app.exemplo.com` e `TLS_MODE=ops@exemplo.com` no `.env`; o `smoke` então valida a cadeia (sem `-k`). **Não testado** (sem domínio/VM); o volume `caddy_data` guarda os certificados.
- Microfone (`getUserMedia`) exige contexto seguro: o acesso público é sempre HTTPS.

## Deploy
```
infra/scripts/deploy.sh --dry-run prod git-<sha>     # mostra o plano, valida o compose, nao altera nada
infra/scripts/deploy.sh prod git-<sha>               # ENV: dev|prod (mesma imagem; muda so o .env)
```
Ordem: valida compose e tag → `pull api web` → sobe o postgres → **`backup.sh` (prod; aborta o deploy se falhar, antes do migrate)** → `harden-postgres.sh` → `migrate` (Flyway) →
`up -d --wait` (todos healthy) → smoke `/api/ready` e `/` pelo proxy → grava `current`/`previous` em `$CIFRAI_STATE_DIR` (padrão `~/.local/state/cifrai`, fora do git).
No primeiro deploy (banco sem schema) o backup é pulado. Falhou em healthy/smoke: o estado não é atualizado e a mensagem aponta o rollback.

## Rollback
```
infra/scripts/rollback.sh prod            # volta para a "previous" registrada
infra/scripts/rollback.sh prod git-<sha>  # ou uma tag explicita
```
Redeploya só as **imagens** (sem backup/migrate; `up -d --wait` + smoke). **A migração não é revertida**: a API antiga tem de ser compatível com o schema novo
(expandir → migrar → contrair; nunca remova/renomeie coluna na mesma release que para de usá-la). Dados corrompidos ou schema incompatível = DR: `backup-restore.md`, seção 4.
Depois do rollback `current` e `previous` se invertem. Para reverter o rollback, rode `rollback.sh` de novo.

## Verificação rápida
```
docker compose -f compose.yaml -f compose.prod.yaml ps      # todos healthy (IMAGE_TAG=<tag atual> no ambiente)
curl -fsS https://<dominio>/api/ready                        # {"status":"ready"}
```
Segurança dos containers em prod: `read_only`, `cap_drop: ALL` (+ só o mínimo: Postgres precisa de CHOWN/DAC_OVERRIDE/FOWNER/SETUID/SETGID para o entrypoint; Caddy,
de NET_BIND_SERVICE porque o binário carrega essa file capability), `no-new-privileges`, `init`, `stop_grace_period`, limites de memória/CPU/pids, logs com rotação (10m x 3).
