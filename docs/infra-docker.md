# Docker, Compose e promoção dev → prod

> Movido do `CLAUDE.md` (seção 7) para poupar contexto. Leia antes de mexer em Dockerfiles, compose, Caddy, CI ou deploy (agente `devops-infra`: sempre).

- Imagens multi-stage, usuário **não-root**, sem `latest`, versões fixas, `.dockerignore` rigoroso.
- Todo serviço com `healthcheck`, limites de recurso e `restart: unless-stopped` em prod.
- **Build uma vez, promove a mesma imagem**: CI gera imagem com tag = git SHA; dev e prod diferem só por variáveis de ambiente.
- Config 12-factor: tudo por env; segredos fora do git (`.env` ignorado, `.env.example` versionado).
- Deploy = `infra/scripts/deploy.sh <ENV> <TAG>`; rollback = redeploy da tag anterior. Backup do schema antes de migração em prod.
- Kubernetes só se surgir necessidade (vários hosts, autoscaling, zero-downtime estrito). Manter API stateless para facilitar a migração.
