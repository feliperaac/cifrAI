# Docker, Compose e promoção dev → prod

> Movido do `CLAUDE.md` (seção 7) para poupar contexto. Leia antes de mexer em Dockerfiles, compose, Caddy, CI ou deploy (agente `devops-infra`: sempre).

- Imagens multi-stage, usuário **não-root**, sem `latest`, versões fixas, `.dockerignore` rigoroso.
- Todo serviço com `healthcheck`, limites de recurso e `restart: unless-stopped` em prod.
- **Build uma vez, promove a mesma imagem**: CI gera imagem com tag = git SHA; dev e prod diferem só por variáveis de ambiente.
- Config 12-factor: tudo por env; segredos fora do git (`.env` ignorado, `.env.example` versionado).
- Deploy = `infra/scripts/deploy.sh <ENV> <TAG>`; rollback = redeploy da tag anterior. Backup do schema antes de migração em prod.
- Kubernetes só se surgir necessidade (vários hosts, autoscaling, zero-downtime estrito). Manter API stateless para facilitar a migração.
- **Servidor unico em modo prod real (8088/8443):** `compose.yaml + compose.prod.yaml + infra/compose.local-build.yaml` (build local, tag `git-<sha>`, sem GHCR). Troca do stack dev: `infra/scripts/cutover-8088.sh preflight|apply|rollback` (runbook `docs/runbooks/cutover-prod-8088.md`). Provas isoladas: `infra/scripts/test-prod-local.sh` e `infra/scripts/test-cutover.sh`.
- **Imagens base fixadas por digest** (`tag@sha256:...`) em Dockerfiles, `compose.yaml` e `test-caddy-hardening.sh`; ao subir de versao, atualize tag e digest juntos (`docker buildx imagetools inspect <tag>`).
