# CifrAI — CLAUDE.md

> App estilo Duolingo para aprender **violão** do zero. Webapp (PWA) primeiro; depois empacotado como APK via Capacitor (WebView). Idioma do produto: **pt-BR**. Idioma do código e identificadores: **inglês**. Documentação: **pt-BR**.

## 1. Protocolo obrigatório (em toda sessão)

1. **Leia `task_state.md`** antes de qualquer coisa (só ele e `tail -n 30 validation_log.md`; nada além disso até precisar). Ele é a fonte da verdade sobre o que está aberto, em andamento e bloqueado; o que já foi concluído fica em `docs/historico-tarefas.md`.
2. Escolha **uma** tarefa por vez (a de maior prioridade não bloqueada). Marque-a como `[~]` em andamento.
3. **Delegue** ao agente certo (seção 9). Tarefas que cruzam camadas são quebradas em subtarefas por camada.
4. Implemente em passos pequenos, com testes junto do código.
5. **Valide** (seção 8) e **registre evidências** em `validation_log.md` (comando executado + resultado real).
6. Atualize `task_state.md` (`[x]` só se houver entrada correspondente no `validation_log.md`).
7. Nunca declare "pronto/funcionando" sem evidência de comando executado. "Deveria funcionar" não é validação.

## 2. Decisões de arquitetura (resumo)

| Área | Decisão | Motivo |
|---|---|---|
| Linguagem | **TypeScript (strict)** em tudo | Um idioma, tipos e schemas compartilhados front/back, ótimo para IA e iteração rápida |
| Front | React + Vite + PWA (`vite-plugin-pwa`), TanStack Query, Zustand, React Router, Tailwind + design tokens | Mobile-first, offline, leve |
| Back | Node.js LTS + Fastify + Zod | Rápido, validação na borda, boa DX |
| Banco | **PostgreSQL 17** em container (volume nomeado) via `pg` (node-postgres) | Stack autocontido (`compose up`), CI testa migrações e integração de verdade, DDL transacional (ADR-0005) |
| Migrações | Flyway (container) com SQL versionado em `db/migrations` | Simples, auditável, funciona em PostgreSQL |
| Proxy/TLS | Caddy | HTTPS automático em prod e certificado interno em dev (microfone exige HTTPS) |
| Áudio | Web Audio API + AudioWorklet | Afinador, metrônomo, tons de referência |
| Mobile | PWA → **Capacitor** (WebView Android) | Mesmo código, melhor acesso a permissões/áudio que WebView "crua" |
| Infra | Docker + Compose (dev VM → prod VM). Kubernetes só quando houver necessidade real | Simplicidade primeiro |
| Monorepo | pnpm workspaces | Compartilhar `shared` e `content` |

Qualquer mudança nesta tabela exige um ADR curto em `docs/adr/` e consulta ao `gemini-architect`.

## 3. Estrutura do repositório

```
cifrai/
├── CLAUDE.md  AGENTS.md  task_state.md  validation_log.md
├── .claude/agents/            # subagentes
├── apps/
│   ├── web/                   # React + Vite PWA
│   └── api/                   # Fastify
├── packages/
│   ├── shared/                # schemas Zod, tipos, constantes (cordas, notas, cifras)
│   └── content/               # lições/exercícios em JSON validado por Zod (conteúdo como código)
├── db/
│   ├── migrations/            # V001__create_users.sql ...
│   └── seeds/
├── infra/
│   ├── docker/                # Dockerfiles
│   ├── caddy/Caddyfile
│   └── scripts/               # deploy.sh, rollback.sh, backup.sh
├── compose.yaml               # base
├── compose.dev.yaml           # overrides de dev (hot reload)
├── compose.prod.yaml          # overrides de prod
├── .env.example
└── docs/adr/                  # decisões de arquitetura
```

## 4. Comandos (alvo da Fase 0; ajuste ao criar)

```
pnpm install
pnpm dev                       # sobe web + api localmente
pnpm lint && pnpm typecheck
pnpm test                      # unit (Vitest)
pnpm test:e2e                  # Playwright (viewport mobile)
pnpm content:validate          # valida todo packages/content contra o schema
pnpm validate                  # pipeline local: format, lint, tipos, testes, build web e imagens Docker
pnpm validate --e2e            # + E2E Playwright (Chromium e libs do sistema; a CI sempre roda)
pnpm validate --stack          # + sobe o stack, confere /api/health, /api/ready e /; sempre derruba ao final
pnpm validate --db             # + Postgres efêmero (projeto cifrai-dbtest): Flyway, privilégios do cifrai_app, modelo de progresso e integração da API
                               # detalhes e como registrar evidência: docs/validacao.md
docker compose -f compose.yaml -f compose.dev.yaml up --build
docker compose -f compose.yaml -f compose.dev.yaml run --rm migrate
```

## 5. Convenções de código

- TypeScript `strict`, sem `any` (use `unknown` + Zod). ESLint + Prettier obrigatórios.
- Validação **na borda** (request/response) com Zod; tipos derivados dos schemas em `packages/shared`.
- Funções pequenas, nomes descritivos, sem comentários que repetem o código; comente o "porquê".
- Commits no padrão Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:`, `test:`).
- Erros da API em formato único: `{ "error": { "code": "...", "message": "..." } }`.
- IDs de conteúdo são **estáveis e legíveis** (`u02.l03.e01`); nunca reutilize ou renumere.
- Strings de UI em catálogo (não hardcoded em componentes), mesmo com só pt-BR.

## 6. PostgreSQL 17: regras

Detalhe completo em `docs/postgres.md` (leia antes de mexer em `db/`, `infra/postgres/` ou SQL da API). Inegociável aqui: papéis `cifrai_admin`/`cifrai_mig`/`cifrai_app` (nunca superusuário na app, ADR-0005), **sempre parâmetros `$n`**, sem `SELECT *`, constraints nomeadas, migração aplicada em prod é imutável, backup antes de migrar em prod.

## 7. Docker, Compose e promoção dev → prod

Detalhe em `docs/infra-docker.md` (leia antes de mexer em Dockerfile, compose, Caddy, CI ou deploy). Inegociável aqui: imagens multi-stage, não-root, sem `latest`; **build uma vez, promove a mesma imagem** (tag = git SHA); config só por env, segredos fora do git; deploy por `infra/scripts/deploy.sh <ENV> <TAG>`.

## 8. Definition of Done

Uma tarefa só está concluída quando **todos** forem verdadeiros e registrados no `validation_log.md`:

- [ ] `pnpm lint` e `pnpm typecheck` sem erros
- [ ] Testes novos/alterados passam (`pnpm test`); E2E quando houver fluxo de UI
- [ ] `pnpm content:validate` passa (se mexeu em conteúdo)
- [ ] Build Docker funciona e containers ficam `healthy`
- [ ] Migrações aplicam do zero **e** sobre o estado anterior
- [ ] UI testada em viewport 360×640 (mobile) e com teclado/leitor de tela básico
- [ ] Sem segredo no diff; revisão do `security-reviewer` em mudanças de auth/dados/infra
- [ ] `task_state.md` atualizado

## 9. Agentes e quando acioná-los

| Agente | Acione para |
|---|---|
| `gemini-architect` | Decisões de arquitetura, ADRs, segunda opinião, revisão de trade-offs (usa MCP do Gemini) |
| `frontend-ui` | Telas, componentes, diagramas de acordes, fluxo de lição, PWA, acessibilidade |
| `backend-api` | Rotas Fastify, regras de negócio, auth, XP/streak, sync de progresso |
| `postgres-db` | Modelagem, migrações, queries, tuning, seeds, papéis e backup |
| `devops-infra` | Dockerfiles, compose, Caddy, CI, deploy dev→prod, kube futuro |
| `pedagogy-content` | Currículo, lições, exercícios, progressão, conteúdo de violão |
| `audio-dsp` | Afinador, metrônomo, detecção de pitch, tons de referência |
| `qa-validator` | Plano e execução de validação, testes, evidências no log |
| `security-reviewer` | Revisão de auth, OWASP, segredos, LGPD, supply chain |
| `security-hardening` | Implementar bloqueios de ataque/acesso, anti-vazamento e sniffing, hardening, conformidade LGPD (o reviewer só audita) |

Regra de orquestração: o agente principal **planeja e integra**; subagentes executam dentro do seu escopo e devolvem relatório objetivo (o que mudou, como validar, riscos).

## 10. Conteúdo e direitos autorais

- **Nunca** incluir letra de música protegida por direitos autorais. Use músicas de **domínio público/folclore** (verificar cada uma e registrar a fonte), exercícios originais, ou apenas **progressões de acordes** com "estilo de".
- Cifras de músicas populares: só a progressão e o padrão rítmico, sem letra.
- Conteúdo pedagógico de técnica deve incluir aviso de segurança: pausas, sem dor, parar se houver desconforto nos pulsos/dedos.

## 11. Proibido

- Commitar segredos, `.env`, dumps de banco (`backups/`) ou senhas dos papéis.
- Usar superusuário (`cifrai_admin`/`postgres`) na aplicação; SQL por concatenação; `SELECT *`.
- Editar migração já aplicada.
- Marcar tarefa como concluída sem evidência.
- Adicionar dependência sem justificar no PR/log (tamanho, licença, manutenção).
- Instalar o app como "site embrulhado" sem funcionalidade offline/áudio: o valor está no PWA completo.

## 12. Git, segurança e contexto (lean-agentic-project)

- **`git commit` e `git push` só com autorização explícita do usuário**, depois de `pnpm validate` (ou os gates da tarefa) passar e do registro no `validation_log.md`. Reforçado em `.claude/settings.json` (`ask`). Push só se o usuário pedir.
- **Produção é somente leitura por padrão.** Teste antes em dev, cópia ou dump; escrita em prod exige confirmação explícita e rollback (`deploy.sh`/`rollback.sh`).
- **Segredos:** nunca ler nem imprimir `.env` e `.mcp.json` (deny em `.claude/settings.json`); só `.env.example`. Para MCP externo (Gemini) envie só código e estrutura sanitizados, sem segredos, hosts/IPs internos, dados pessoais ou dumps.
- **Contexto:** `validation_log.md` só com `tail`/`grep`; logs e saídas longas filtrados antes de entrar na conversa; exploração ampla vai para subagente, que devolve no máximo ~15 linhas (arquivos alterados, decisões, riscos, próximo passo). Sessão longa: `/handoff` e depois `/clear`.
- **`task_state.md` é estado, não histórico:** ao fechar uma tarefa, mova a linha `[x]` para `docs/historico-tarefas.md`. Checklist de review: `docs/review-checklist.md`. Comandos: `/start`, `/handoff`, `/validate`, `/review`.

## Agent skills

### Issue tracker

Issues e specs ficam no GitHub Issues de `feliperaac/cifrAI` (via CLI `gh`, ainda a instalar). O andamento do roadmap continua em `task_state.md`. Ver `docs/agents/issue-tracker.md`.

### Triage labels

Vocabulário padrão: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. Ver `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` na raiz (criado sob demanda) e `docs/adr/`. Ver `docs/agents/domain.md`.
