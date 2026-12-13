# Runbook: cutover do stack dev para o modo prod real (8088/8443)

Contexto: H1/H2/H9 em `docs/seguranca/hardening-2026-12-13.md`. O stack `cifrai` (portas 8088/8443, `cifrai.feliperalab.com`) roda `compose.yaml + compose.dev.yaml`
(Vite dev server, API em `tsx watch`, sem CSP, sem `read_only`/`cap_drop`). Este runbook troca para `compose.yaml + compose.prod.yaml + infra/compose.local-build.yaml`:
web estático (Caddy, CSP), API `node dist/server.js` com `NODE_ENV=production`, 5173/3000/5432 **não** publicadas, `read_only` + tmpfs, `cap_drop ALL`, `no-new-privileges`,
`pids_limit`, limites de memória, usuário não-root. Imagens construídas **localmente**, tag = `git-<sha>` (sem GHCR por enquanto). Mesmo projeto, mesmos volumes (`pg_data`, `caddy_*`): **nenhum dado é recriado**.
Nunca toca em 80/443 (`arasuper-app`, `proxy-nginx`).

Tudo é feito por `infra/scripts/cutover-8088.sh` (`preflight` | `apply` | `rollback`). Ensaio completo num projeto isolado: `infra/scripts/test-cutover.sh`; prova do desenho: `infra/scripts/test-prod-local.sh`.

## 0. O que o `.env` precisa (só nomes)
Obrigatórias (o `preflight` recusa, listando só os nomes que faltam): `POSTGRES_PASSWORD`, `PG_MIG_PASSWORD`, `PG_APP_PASSWORD`, `SESSION_SECRET`, `PG_SCHEDULER_PASSWORD`, `DELETION_HMAC_KEY`
(base64 de >= 32 bytes; `DELETION_HMAC_KEY_VERSION` opcional, padrão 1). Devem ser **as mesmas** do banco/da API atuais: a API nova usa `cifrai_app` e `cifrai_scheduler` (o preflight testa o login dos dois no banco em execução).
Mantenha também `HTTP_PORT=8088` e `HTTPS_PORT=8443` (o script recusa outros valores, para nunca cair em 80/443), `SITE_ADDRESS`, `DEFAULT_SNI`, `TRUSTED_EDGE_PROXIES`, `APP_ORIGINS` como hoje.
Não definir `CONTENT_EXTRA_DIRS` nem `ADMIN_DEV_INSECURE_COOKIE` (a API em produção recusa). `ADMIN_ENABLED` só se o admin estiver configurado (`admin-deploy.md`; senão a API recusa e o preflight avisa).
`.env` com `chmod 600`. Se o papel `cifrai_scheduler` ainda não existir no banco: `PG_SCHEDULER_PASSWORD=... infra/scripts/add-backoffice-scheduler-role.sh` (`papel-backoffice.md`).

## 1. Pré-requisitos
1. Commit do código a publicar no checkout do servidor (a imagem é `git-<sha>`; o script recusa árvore suja, `ALLOW_DIRTY=1` marca a tag como `-dirty`).
2. `docker compose ps` do projeto `cifrai` saudável (é o estado para o qual o rollback volta).

## 2. Preflight (sem indisponibilidade; pode rodar quando quiser)
```
infra/scripts/cutover-8088.sh preflight
```
Valida: permissão do `.env`, variáveis obrigatórias, portas, `compose config`, **publica só 8088/8443**, constrói `cifrai-api:git-<sha>` e `cifrai-web:git-<sha>` (o stack atual segue no ar),
roda a API nova com o `.env` real (sem banco) para pegar `ConfigError`, e testa o login de `cifrai_app` e `cifrai_scheduler`. **Qualquer falha aborta antes de derrubar qualquer coisa.** Não imprime valores do `.env`.

## 3. Cutover
```
infra/scripts/cutover-8088.sh apply
```
Ordem: preflight de novo → `pg_dump -Fc` do banco para `backups/pre-cutover-<tag>-<ts>.dump` (600, verificado com `pg_restore -l`, **fora do git**) → marca as imagens dev atuais como `cifrai-{api,web}-dev:pre-cutover`
→ [janela] recria o postgres com a config prod (read_only, sem porta no host) → `harden-postgres.sh` → `migrate` (Flyway, V024 e o que faltar) → `up -d --wait` de api/web/proxy → smoke (`/api/ready` 200, `/` 200, `/src/main.tsx` 404, CSP e HSTS).
Qualquer falha após o backup dispara o **rollback automático**. **Indisponibilidade esperada: cerca de 1 minuto** (o ensaio mediu o valor real, ver `validation_log.md` VL-0100; pior caso: postgres com recuperação longa, até 2 min). O banco reinicia (`restart`), então sessões em andamento recebem 502 durante a janela; as sessões/cookies continuam válidos (`SESSION_SECRET` igual).

## 4. Verificação
```
docker compose -p cifrai -f compose.yaml -f compose.prod.yaml -f infra/compose.local-build.yaml ps      # IMAGE_TAG=git-<sha> no ambiente
curl -sk -o /dev/null -w '%{http_code}\n' --resolve cifrai.feliperalab.com:8443:127.0.0.1 https://cifrai.feliperalab.com:8443/src/main.tsx   # 404
curl -sk https://cifrai.feliperalab.com:8443/api/ready                                                   # {"status":"ready"}
ss -ltn | grep -E ':(3000|5173|5432)\b' || echo "dev ports fechadas"
```
Pelo domínio (Cloudflare): `/` abre o app, `/src/main.tsx` dá 404, a página tem `Content-Security-Policy`; login e sync funcionam; logs da API sem `"level":"error"` repetido (agendador conectando como `cifrai_scheduler`).

## 5. Rollback (1 comando)
```
infra/scripts/cutover-8088.sh rollback
```
Sobe de novo `compose.yaml + compose.dev.yaml` com as imagens dev salvas (`:pre-cutover`, sem rebuild; indisponibilidade ~30-60 s). As migrações aplicadas **não** são revertidas (a API dev é compatível; compatibilidade expandir→migrar→contrair).
Dados corrompidos ou schema incompatível: restaurar o dump `backups/pre-cutover-*.dump` (`docs/runbooks/backup-restore.md`, seção 4).

## 6. Depois
- Novo deploy de código: `git pull` → `infra/scripts/cutover-8088.sh apply` (idempotente: reconstrói, faz backup, migra, troca). Quando o CI voltar a publicar no GHCR, use `infra/scripts/deploy.sh prod <tag>` sem `infra/compose.local-build.yaml`.
- O dev local passa a ser um projeto separado (`docker compose -p cifrai-dev ...` com outras portas); não rode `compose.dev.yaml` no projeto `cifrai`.
- Sem Postgres em `127.0.0.1:5432` no host: acesso via `docker compose exec postgres psql` (ou `backup.sh`).
- Riscos conhecidos: o backup do cutover é local (`pg_dump` sem criptografia, modo 600); use `backup.sh` (age + offsite) para a rotina. Cloudflare continua vendo o tráfego em claro (H10).
