> **Correção (2026-12-13, depois):** o servidor em que o H1 foi observado é o ambiente **DEV**, não a produção (a produção ainda será provisionada). O H1 (e o H2) passam a ser requisitos da produção: ela deve subir por `compose.prod.yaml`/`deploy.sh`, nunca com `compose.dev.yaml`. O desenho do modo prod está provado em projeto isolado (`test-prod-local.sh`).

# Hardening, 1ª passada (security-hardening), 2026-12-13 (VL-0098)

Escopo: segredos no repositório e no histórico, canal e cabeçalhos, API (limites), supply chain, LGPD (`docs/lgpd/`). Não repete os achados de `revisao-f1-26-9*.md`.

## Achados

| ID | Severidade | Achado | Evidência | Dono / ação |
|---|---|---|---|---|
| H1 | **Alta** | O stack declarado produção (projeto `cifrai`, 8088/8443, `cifrai.feliperalab.com`) roda `compose.yaml + compose.dev.yaml`: API com `NODE_ENV=development` em `tsx watch` com o código montado do repositório; o web é o **Vite dev server** atrás do Caddy. Consequências: código-fonte servido (`GET /src/main.tsx` = 200 pelo domínio), sem a CSP de `Caddyfile.web` (a página não tem CSP), qualquer edição de arquivo em `apps/` recarrega produção na hora, sem `read_only`/`cap_drop`/`no-new-privileges`/`pids_limit`, `allowedHosts: true` no Vite (desliga a proteção contra DNS rebinding) | `docker inspect` (config_files, Env, Cmd), `curl` em 127.0.0.1:8443 com SNI do domínio | `devops-infra` + decisão do usuário: subir prod por `deploy.sh` com `compose.prod.yaml` e imagem do GHCR (F5-03). Não alterado nesta passada (não reiniciar o stack) |
| H2 | **Média** | Vite dev exposto direto em `0.0.0.0:5173` (fora do Caddy: sem HSTS/TLS) | `ss -ltn` | `devops-infra`: `127.0.0.1:` em `compose.dev.yaml` ou some com H1. Conferir firewall da VM |
| H3 | Média | Sem timeout de cabeçalho no Caddy e `requestTimeout` 0 no Fastify: slowloris segura conexões indefinidamente | Teste negativo com o Caddyfile anterior: conexão viva 30 s | **Corrigido** no Caddyfile (`read_header 10s`, `idle 2m`, `max_header_size 32KB`). `backend-api`: definir `requestTimeout`/`connectionTimeout` no Fastify como 2ª camada |
| H4 | Baixa | Corpo grande em `/api` era repassado inteiro à API (o `bodyLimit` de 100 KB só corta lá) | Negativo: 2 MB = 200 com upstream que lê o corpo | **Corrigido**: `request_body max_size 1MB` no `/api` (413) |
| H5 | Baixa | Sem COOP no host do app; `Via: 1.1 Caddy` exposto | `curl -D -` | **Corrigido**: `Cross-Origin-Opener-Policy same-origin-allow-popups` (compatível com o popup do GIS) e `-Via` |
| H6 | Baixa | `.dockerignore` não excluía `.mcp.json`, `secrets/`, chaves e dumps (os Dockerfiles copiam caminhos explícitos, então não vazava hoje) | Build de contexto | **Corrigido** e provado (`.env`, `.mcp.json`, `secrets` ausentes do contexto) |
| H7 | Baixa | Logs da API guardam o IP do cliente (`remoteAddress`) sem prazo em dias | `log-serializers.ts` | `backend-api`/decisão: truncar ou definir prazo; constar na política |
| H8 | Baixa | `/v1/auth/*` e `/v1/sync` têm rate limit por rota, mas não há limite global (rate limit `global: false`); `/ready` faz ping no banco sem limite | `app.ts` | `backend-api`: limite global folgado (ex.: 300/min/IP) |
| H9 | Baixa | Imagens fixadas por tag, não por digest (`postgres:17.12-alpine`, `caddy:2.10.2-alpine`, `node:24.11.1-alpine3.22`, `flyway:13.12.2-alpine`) | compose/Dockerfiles | `devops-infra`: digest + Renovate/Dependabot |
| H10 | Info | Cloudflare termina o TLS: vê senhas e cookies em claro | Arquitetura | Declarado em `docs/lgpd/operadores-e-transferencia.md` |
| H11 | Info | Senhas de Postgres efêmero passadas por `-e VAR=valor` em `validate.sh` (argv visível no `ps` do host durante o teste) | `infra/scripts/validate.sh` | Valores aleatórios e descartáveis; opcional usar `--env-file` |

## Varredura de segredos
Script próprio (regras de chave AWS/Google/GitHub/Slack/Stripe/OpenAI/Anthropic, chave privada PEM/`age`, JWT, URL com senha, `otpauth`, atribuições de alta entropia) sobre `git log --all -p` (157 commits) e 281 blobs inalcançáveis locais: **nenhum segredo real**. Os 54 acertos no histórico são valores de teste, identificadores ou referências a variáveis. Nenhum `.env`, `.mcp.json`, `secrets/`, chave ou dump jamais foi versionado; `.env.example`/`.mcp.json.example` só com `CHANGE_ME`/vazio. Blobs inalcançáveis locais incluem traces do Playwright (nunca enviados); `git gc --prune=now` opcional.

## Supply chain
`pnpm audit --prod`: nenhuma vulnerabilidade. `pnpm audit` total: 1 crítica + 2 altas (`cross-spawn` via eslint, só Windows), 8 moderadas (vitest/@vitest/mocker, minimatch, glob, terser), 1 baixa: todas de desenvolvimento/build, não chegam às imagens de prod. Lockfile congelado (`--frozen-lockfile` na CI e Dockerfiles); pnpm 12 com scripts de instalação bloqueados por padrão (`allowBuilds`); argon2 é `@node-rs/argon2` (binário pré-compilado). CI: `permissions: contents: read`, `packages: write` só no job de publicação, actions fixadas por SHA.

## Teste
`infra/scripts/test-caddy-hardening.sh` sobe Caddy efêmero (rede interna própria, upstreams falsos) e prova: HSTS, nosniff, Referrer, Permissions, COOP, sem Via, `/admin-api` 404 no host do app, 413 > 1 MB, 431 > 32 KB, slowloris cortado em ~10 s, TLS 1.1 recusado. `CADDYFILE=<arquivo>` roda contra outra versão (controle negativo).

## Atualizacao (VL-0100): H1/H2/H9
Modo prod real desenhado e provado em projeto isolado; cutover pronto e ensaiado, **ainda nao aplicado** ao stack real (`docs/runbooks/cutover-prod-8088.md`). H9: imagens base fixadas por digest (falta automatizar a atualizacao: Renovate/Dependabot). H2 some com o cutover (5173 deixa de ser publicada).
