# validation_log.md — CifrAI

> Registro **cronológico e imutável** de validações. Cada entrada prova o que foi verificado, com comando e saída reais. Nunca edite entradas antigas; se algo mudou, crie uma nova entrada referenciando a anterior.

## Como registrar

```
## VL-XXXX — <título curto>
- **Data:** AAAA-MM-DD
- **Tarefa:** F?-?? (de task_state.md)
- **Agente:** <quem executou>
- **Commit/Tag:** <git sha ou "sem commit">
- **Ambiente:** dev-vm | local | prod-vm
- **Escopo validado:** <o que foi testado>
- **Comandos executados:**
  1. `comando`  → resultado resumido (cole as linhas relevantes da saída)
- **Resultado:** ✅ passou | ❌ falhou | ⚠️ passou com ressalvas
- **Evidências:** <logs, prints, caminhos de relatório>
- **Problemas encontrados:** <ou "nenhum">
- **Ações/pendências:** <ou "nenhuma">
```

## Gates padrão (use como checklist em cada entrada)

| Gate | Comando / critério |
|---|---|
| G1 Lint | `pnpm lint` sem erros |
| G2 Tipos | `pnpm typecheck` sem erros |
| G3 Unit | `pnpm test` verde |
| G4 Conteúdo | `pnpm content:validate` verde |
| G5 Migração limpa | Flyway aplica `V001..Vn` em schema vazio |
| G6 Migração incremental | Flyway aplica nova versão sobre estado anterior |
| G7 Build Docker | `docker compose build` sem erro |
| G8 Saúde | `docker compose ps` com todos `healthy`; `GET /ready` = 200 (inclui Oracle) |
| G9 E2E mobile | `pnpm test:e2e` (viewport 360×640) verde |
| G10 Segurança | Sem segredos no diff; revisão do `security-reviewer` quando aplicável |
| G11 A11y básica | Contraste AA, navegação por teclado, alvos ≥ 48px |
| G12 Áudio (quando aplicável) | Testado em navegador real com microfone, via HTTPS |

## Regras
- Falha também é registrada (com causa e correção), não apague.
- "Não executado" é um resultado válido; escreva o motivo.
- Evidência vazia = validação inválida.

---

## VL-0001 — Planejamento inicial e scaffolding de documentos
- **Data:** 2026-11-15
- **Tarefa:** pré-F0
- **Agente:** planejamento (Claude)
- **Commit/Tag:** sem commit
- **Ambiente:** local
- **Escopo validado:** criação dos documentos de governança (CLAUDE.md, AGENTS.md, task_state.md, validation_log.md, agentes)
- **Comandos executados:** nenhum (somente documentação)
- **Resultado:** ⚠️ não validado em execução; nenhum código existe ainda
- **Evidências:** n/a
- **Problemas encontrados:** nenhum
- **Ações/pendências:** executar F0-01 e F0-02; confirmar nome do pacote do MCP do Gemini (D5); confirmar versão de Node/pnpm e registrar aqui

---

## VL-0002 — F0-01 Monorepo pnpm
- **Data:** 2026-11-15
- **Tarefa:** F0-01
- **Agente:** devops-infra (reverificado pelo agente principal)
- **Commit/Tag:** sem commit (não há repositório git)
- **Ambiente:** local, Node v20.20.2, pnpm 12.21.0 (via corepack em `~/.local/bin`)
- **Escopo validado:** workspaces `apps/web`, `apps/api`, `packages/shared`, `packages/content`; ESLint flat + Prettier; tsconfig base strict; `.nvmrc`
- **Comandos executados:** `pnpm install --frozen-lockfile`; `pnpm lint`; `pnpm typecheck`; `pnpm test`; `pnpm format:check` e checagem negativa de `no-explicit-any` (agente)
- **Resultado:** ✅ install ok; lint "No issues found"; typecheck 4/4 Done; test 4/4 arquivos passando; `no-explicit-any` falha como esperado
- **Evidências:** saídas acima reexecutadas pelo agente principal
- **Problemas encontrados:** Node local é 20.20.2, mas `.nvmrc`/`engines` pedem 24 (só aviso, sem `engine-strict`). Nada foi rodado em Node 24.
- **Ações/pendências:** CI e Dockerfiles (F0-03, F0-09) devem usar Node 24 e ativar pnpm 12.21.0 via corepack; instalar Node 24 localmente; `content:validate` é placeholder até F1-01; `.dockerignore` exclui `*.md`

---

## VL-0003 — F0-02 ADR-0001 (stack e estrutura)
- **Data:** 2026-11-15
- **Tarefa:** F0-02
- **Agente:** gemini-architect (arquivo conferido pelo agente principal)
- **Commit/Tag:** sem commit
- **Ambiente:** local
- **Escopo validado:** `docs/adr/0001-stack-e-estrutura.md` (91 linhas; Contexto, Decisão, Alternativas, Consequências, Critérios de aceite, Segunda opinião); status **proposto**
- **Comandos executados:** consulta ao Gemini via MCP (`gemini-3.8-flash`; `gemini-2.5-pro` deu 404); `wc -l` e `grep` no ADR (sem dados pessoais/caminhos)
- **Resultado:** ✅ ADR criado com segunda opinião registrada. Documentação apenas, sem código.
- **Evidências:** o agente confirmou na documentação oficial que o thin mode não suporta NNE; "19c deprecated na Community" (Gemini) NÃO foi confirmado e o Flyway foi mantido
- **Problemas encontrados:** a recusa da correção de microfone do Gemini no Capacitor não foi conferida em fonte
- **Ações/pendências:** o usuário decide aceitar o ADR; ADR-0002 (sync por eventos) antes de F1-07; verificar NNE em F0-04; fechar D4 em F0-05; confirmar microfone em F4-02; decidir versão do Node (24 vs mais nova)

---

## VL-0004 — F0-03 Dockerfiles, compose e Caddy
- **Data:** 2026-11-15
- **Tarefa:** F0-03
- **Agente:** devops-infra (reverificado pelo agente principal)
- **Commit/Tag:** sem commit
- **Ambiente:** local, Docker 29.4.3, Compose v5.1.3; portas 8088/8443 (80/443 ocupadas no host); variáveis ORACLE_* com valores dummy exportados só no shell
- **Escopo validado:** `infra/docker/{api,web}.Dockerfile`, `compose.yaml`, `compose.dev.yaml`, `infra/caddy/Caddyfile` (+ `Caddyfile.web`), placeholders em `infra/placeholder/`
- **Comandos executados:** `docker compose -f compose.yaml -f compose.dev.yaml config -q`; `up -d --build`; espera por healthy; `curl -sk https://localhost:8443/api/ready` e `/`; `exec api id`; `down -v`
- **Resultado:** ✅ config ok; 3 containers (api, web, proxy) `healthy`; `/api/ready` devolveu `{"status":"ready","placeholder":true,"oracle":"not-checked"}`; `/` HTTP 200 via HTTPS; api roda como uid=1000(node); `down -v` limpou tudo. O agente também validou o build prod (`compose.yaml` sozinho), headers de segurança e 308 de HTTP para HTTPS.
- **Evidências:** saídas acima, reexecutadas pelo agente principal
- **Problemas encontrados:** o corepack do Node 24.11.1 quebra com pnpm 12 (contornado com `corepack@0.36.0` nos Dockerfiles). Hot reload (`node --watch`) não testado. O `/ready` é placeholder e não checa o Oracle. O `.env` não existe e é obrigatório para subir (`ORACLE_SERVICE` e `ORACLE_PASSWORD`).
- **Ações/pendências:** remover `infra/placeholder` e trocar os stages `build`/`CMD` em F0-06/F0-07; criar `compose.prod.yaml` (`read_only`, `cap_drop`, restringir admin do Caddy em `:2019`, domínio real) em F0-09 ou F5; redirect HTTP→HTTPS perde a porta quando ≠ 80/443; revisão do `security-reviewer` ainda não feita (infra)

---

## VL-0005 — Correção do gate de lint (regressão após F0-03/F0-04)
- **Data:** 2026-11-15
- **Tarefa:** correção transversal (F0-01/F0-03)
- **Agente:** agente principal
- **Problema:** `pnpm lint` falhava com 5x `no-undef` em `infra/placeholder/*.mjs` (globals do Node não declarados para `.mjs`); VL-0004 não havia rodado o lint. `format:check` também acusava `compose*.yaml`, `api-server.mjs` e `oracle-check.mjs`.
- **Correção:** globals do Node declarados em `eslint.config.js` para `*.mjs`/`*.js` (sem nova dependência); removido o comentário `/* global */` redundante de `oracle-check.mjs` (causava `no-redeclare`); `prettier --write` nos arquivos citados (só formatação)
- **Comandos executados:** `pnpm lint`; `pnpm format:check`; `pnpm typecheck`; `pnpm test`; `node --check apps/api/scripts/oracle-check.mjs`; `docker compose ... config -q`
- **Resultado:** ver execução na sessão: lint "No issues found", typecheck 4/4, test 4/4, format ok, compose config ok

---

## VL-0006 — F0-04 Usuários Oracle e conexão thin a partir do container
- **Data:** 2026-11-15
- **Tarefa:** F0-04
- **Agente:** oracle-db (scripts) + usuário (criação dos usuários como DBA) + agente principal (teste de conexão)
- **Commit/Tag:** sem commit
- **Ambiente:** Oracle 19c em 192.168.20.242:1521, service `ORCL` (banco non-CDB: `CON_NAME=ORCL`); API em container dev (Node 24.11.1)
- **Escopo validado:** `db/admin/create_users.sql` (executado pelo usuário), `apps/api/scripts/oracle-check.mjs`
- **Comandos executados:** `create_users.sql` pelo usuário (`password_versions` = 11G e 12C); `docker compose -f compose.yaml -f compose.dev.yaml build api`; `docker compose ... run --rm --no-deps -e ORACLE_HOST=192.168.20.242 -e ORACLE_CHECK_DDL=1 api node apps/api/scripts/oracle-check.mjs`
- **Resultado:** ✅ `thin=true oracledb=6.10.0`; `SELECT 1 FROM DUAL -> [{"OK":1}]`; sessão como `CIFRAI_APP` no service `ORCL`; banner de rede "TCP/IP NT Protocol Adapter" (sem NNE); DDL negado com `ORA-01031` como esperado
- **Problemas encontrados:** (1) a imagem dev precisou de rebuild após a dependência `oracledb`; (2) `host.docker.internal` resolve para o host Docker (172.17.0.1), onde NÃO há Oracle, então o teste falhou com `NJS-503` até passar `ORACLE_HOST=192.168.20.242`; (3) a dica de NNE do script aparece em qualquer falha de conexão e é enganosa nesse caso
- **Ações/pendências:** ajustar `ORACLE_HOST=192.168.20.242` no `.env` (e no `.env.example`/docs, pois o Oracle não roda na máquina do Docker); ADR-0001 pediu checar NNE: confirmado sem NNE neste ambiente; concessões de DML por tabela e `CURRENT_SCHEMA` ficam para F0-05/F0-06; `CIFRAI_MIG` ainda não foi testado por conexão

---

## VL-0007 — F0-04 (complemento): conexão do CIFRAI_MIG
- **Data:** 2026-11-15
- **Tarefa:** F0-04 (pendência de VL-0006)
- **Agente:** agente principal
- **Ambiente:** Oracle 19c em 192.168.20.242:1521, service `ORCL`; container dev da API
- **Comandos executados:** `oracle-check.mjs` com `ORACLE_CHECK_DDL=1` e credenciais do `CIFRAI_MIG` (via `--env-file` temporário em scratchpad, removido ao fim; valores não impressos); depois `DROP TABLE CIFRAI_DDL_PROBE PURGE` e conferência em `USER_TABLES`
- **Resultado:** ✅ `thin=true`; `SELECT 1` ok; `SESSION_USER=CIFRAI_MIG`; sem NNE. O CREATE TABLE de sonda funcionou, como esperado para o usuário de DDL (o script rotula como "FALHA", mensagem pensada para o `CIFRAI_APP`).
- **Problemas encontrados:** a sonda `CIFRAI_DDL_PROBE` ficou no schema `CIFRAI_MIG`; removida (0 restantes). `oracle-check.mjs` agora apaga a sonda se o CREATE funcionar. O `.env` tinha espaços antes do `=` (corrigido pelo usuário).
- **Ações/pendências:** `oracle-check.mjs` só lê `ORACLE_USER`/`ORACLE_PASSWORD`; para testar o MIG sem arquivo temporário, aceitar um flag ou variáveis `ORACLE_MIG_*` (decidir em F0-05)

---

## VL-0008 — F0-05 Flyway e migrações base (PARCIAL)
- **Data:** 2026-11-15
- **Tarefa:** F0-05
- **Agente:** oracle-db (reverificado pelo agente principal)
- **Ambiente:** Oracle 19c em 192.168.20.242:1521, service `ORCL`; Flyway Community `flyway/flyway:13.12.2-alpine`
- **Escopo validado:** serviço `migrate` (profile `migrate`) no `compose.yaml`; `db/migrations/V001..V004`; `db/tests/app-privileges.mjs`; `db/README.md`
- **Comandos executados (reexecutados pelo agente principal):** `docker compose --profile migrate run --rm migrate info` e `validate`; teste de privilégios do `CIFRAI_APP` em container. O agente rodou antes `migrate` em schema vazio ("applied 4 migrations ... v004") e de novo ("up to date").
- **Resultado:** ✅ Flyway detecta "Oracle 19.0", 4 migrações em `Success`, `validate` ok; `CIFRAI_APP` faz SELECT/INSERT/UPDATE/DELETE em `USERS` e `APP_SETTINGS`; UNIQUE, CHECK de e-mail minúsculo e `CHECK IS JSON` disparam; CREATE/ALTER/DROP/TRUNCATE dão ORA-01031; `flyway_schema_history` invisível ao APP (ORA-00942)
- **D4:** Flyway Community 13.12.2 atende o Oracle 19c, sem plugin extra
- **Problemas encontrados:** o teste de privilégios, no comando documentado, falhou por caminho depois que o diretório de trabalho do container mudou (efeito da F0-06 em andamento); passou com caminho ajustado
- **LACUNA (DoD):** não foi provado "migração nova aplicada sobre o estado anterior". O `flyway clean` que permitiria o teste foi bloqueado pelo classificador de permissões e não foi autorizado. Fecha com a primeira migração real nova (ex.: F1-07) ou com `clean` autorizado pelo usuário.
- **Ações/pendências:** decisão do usuário sobre `clean`; fechar D4 no ADR; cada tabela nova precisa de migração própria de GRANT; ajustar `db/README.md` ao novo WORKDIR do container da API quando a F0-06 fechar; backup de schema (prod) ainda sem script

---

## VL-0009 — F0-06 Fastify base (/health, /ready, logs, erros)
- **Data:** 2026-11-15
- **Tarefa:** F0-06
- **Agente:** backend-api (reverificado pelo agente principal)
- **Ambiente:** Node local 20.20.2 (imagem usa 24.11.1); Oracle real em 192.168.20.242:1521, service `ORCL`; portas 8088/8443
- **Escopo validado:** `apps/api/src` (config Zod, pool único thin, `/health`, `/ready`, erro padrão, logs pino com redação, shutdown gracioso), `tsup.config.ts`, `infra/docker/api.Dockerfile`, remoção de `infra/placeholder/api-server.mjs`
- **Comandos executados (agente principal):** `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`; `docker compose -f compose.yaml -f compose.dev.yaml up -d --build api proxy web`; `curl -sk https://localhost:8443/api/{health,ready,nada}`; busca por "password" nos logs da api; `down`
- **Resultado:** ✅ format ok; lint sem erros; typecheck 4/4; testes 14 na api + 1 por pacote (todos passam); api, proxy e web `healthy`; `/api/health` → `{"status":"ok"}`; `/api/ready` → `{"status":"ready"}` com o Oracle real; `/api/nada` → 404 `{"error":{"code":"NOT_FOUND",...}}`; 0 ocorrências de "password" nos logs. O agente também validou `/ready` 503 genérico com `ORACLE_SERVICE` inválido, saída com código 1 sem as variáveis obrigatórias e shutdown com exit 0.
- **Problemas encontrados:** `db/tests/app-privileges.mjs` falhava no Prettier (corrigido); o agente rodou `pnpm format` no repo todo (sem git para conferir o que mudou); healthcheck gera 2 linhas de log por chamada
- **Dependências adicionadas (versões exatas, MIT):** fastify 5.12.8, zod 4.6.7, tsx 4.23.15, tsup 9.0.0, @types/oracledb 6.10.1; `pnpm-workspace.yaml` com `esbuild: false` em `allowBuilds`
- **Ações/pendências:** `db/README.md` ainda cita o WORKDIR antigo do container da API; `API` ainda não usa `ORACLE_SCHEMA`/`CURRENT_SCHEMA = CIFRAI_MIG` (decisão da F0-05): precisa entrar no pool antes de qualquer query em tabelas; `compose.prod.yaml` ainda não existe; filtrar `/health` nos logs; `security-reviewer` ainda não revisou a infra

---

## VL-0010 — F0-05 (complemento): migrações sobre o estado anterior
- **Data:** 2026-11-15
- **Tarefa:** F0-05 (fecha a lacuna de VL-0008)
- **Agente:** agente principal, com `flyway clean` autorizado explicitamente pelo usuário
- **Ambiente:** Oracle 19c em 192.168.20.242:1521, service `ORCL`; schema `CIFRAI_MIG`; Flyway 13.12.2
- **Antes do clean:** o schema só continha objetos criados pelas migrações (`USERS`, `APP_SETTINGS`, `flyway_schema_history` e seus índices/LOB), conferido em `USER_OBJECTS`
- **Comandos executados:** `migrate -cleanDisabled=false clean`; `migrate -target=2 migrate` + `info`; `migrate` (V003-V004 sobre V001-V002) ; `migrate` de novo; `validate`; `info`; teste de privilégios do `CIFRAI_APP`
- **Resultado:** ✅ `clean` ok; do zero até v002 (2 migrações); depois v003 e v004 aplicadas sobre o estado anterior ("now at version v004"); reexecução "up to date. No migration necessary."; `validate` "Successfully validated 4 migrations"; as 4 em `Success`; teste de privilégios do `CIFRAI_APP` reexecutado após a recriação
- **Problemas encontrados:** nenhum
- **Ações/pendências:** fechar D4 no ADR ("Flyway Community 13.12.2 aceito"); `clean` só é aceitável em dev (`cleanDisabled` segue true por padrão no Flyway e não está habilitado em nenhum arquivo do projeto); `db/README.md` ainda cita o WORKDIR antigo do container da API; backup de schema em prod ainda sem script

---

## VL-0011 — F0-07 Esqueleto PWA (PARCIAL: sem checagem visual)
- **Data:** 2026-11-15
- **Tarefa:** F0-07
- **Agente:** frontend-ui (reverificado pelo agente principal)
- **Ambiente:** Node local 20.20.2 (imagem usa 24.11.1); portas 8088/8443
- **Escopo validado:** `apps/web` (React 19, Vite 8, Router 7, Tailwind 4, Zustand, vite-plugin-pwa), `infra/docker/web.Dockerfile`, `compose.dev.yaml`, remoção de `infra/placeholder/`
- **Comandos executados (agente principal):** `pnpm format:check`, `lint`, `typecheck`, `test`; `pnpm --filter @cifrai/web build`; `docker compose -f compose.yaml -f compose.dev.yaml up -d --build`; `curl -sk https://localhost:8443/`, `/perfil`, `/api/ready`; `down`
- **Resultado:** ✅ format ok; lint sem erros; typecheck 4/4; testes: web 13, api 14, content 1, shared 1; build gera `manifest.webmanifest` e `sw.js`, precache de 16 entradas (296,85 KiB), JS inicial 266 KB (85 KB gzip); api, web e proxy `healthy`; `/` e `/perfil` 200; `/api/ready` → `{"status":"ready"}`. O agente também confirmou o handshake do HMR (101) atrás do Caddy e `Cache-Control: no-cache` em `/`, `sw.js` e manifest.
- **NÃO VERIFICADO (DoD exige "UI em 360x640 e teclado/leitor de tela básico"):** checagem visual em 360x640 e do tema escuro; comportamento offline real; instalabilidade/Lighthouse (F4-01); navegação por teclado e leitor de tela; atualização real do SW; contraste AA não medido
- **Problemas encontrados:** `compose.dev.yaml` ganhou `mem_limit: 512m` no web (128m matava o Vite por OOM) e `pnpm_config_verify_deps_before_run: 'false'` na api (o pnpm tentava instalar deps do web como usuário `node`); `Caddyfile.web` devolve o HTML do index em `/health` (só o status importa); `TanStack Query` não foi instalado (nada o usa ainda); `happy-dom` no lugar de `jsdom` (que exige Node >= 22.22)
- **Ações/pendências:** checagem visual manual em 360x640 (claro e escuro) e offline; passar `Capacitor.isNativePlatform` em `main.tsx` quando o Capacitor entrar (F4-02); `api.Dockerfile` dev poderia rodar `tsx` direto em vez de depender da variável do pnpm

---

## VL-0012 — F0-07 (complemento): checagem visual manual
- **Data:** 2026-11-15
- **Tarefa:** F0-07 (fecha parte da lacuna de VL-0011)
- **Agente:** usuário (checagem manual); registro pelo agente principal
- **Ambiente:** stack dev em `http://192.168.20.234:5173` (HTTP, fora de `localhost`), navegador do usuário
- **Roteiro:** 360×640 no modo dispositivo; navegação Trilha/Afinador/Perfil e 404; temas claro/escuro/sistema com persistência após recarregar; alvos de toque e foco por teclado; strings pt-BR; console
- **Resultado:** ✅ usuário reportou "tudo ok" em todos os itens do roteiro. Sem defeitos relatados. Não foram anotados valores nem capturas de tela.
- **Ainda NÃO verificado:** offline real e service worker instalado (exigem `localhost`/HTTPS); instalabilidade e Lighthouse (F4-01); leitor de tela; contraste AA medido por ferramenta; atualização real do SW
- **Ações/pendências:** testar offline/SW em `localhost` ou HTTPS antes da F4-01

---

## VL-0013 — F0-10 ADR-0002 (sync por log de eventos)
- **Data:** 2026-11-15
- **Tarefa:** F0-10
- **Agente:** gemini-architect (arquivo conferido pelo agente principal)
- **Commit/Tag:** sem commit
- **Escopo validado:** `docs/adr/0002-sync-por-log-de-eventos.md` (248 linhas; Contexto, Decisão, Alternativas, Consequências, Critérios de aceite, Decisão pendente D1, Segunda opinião); status **proposto**
- **Comandos executados:** consulta ao Gemini via MCP (`gemini-3.8-flash`, briefing sanitizado); `wc -l` e `grep` no ADR (sem dados pessoais, caminhos ou IPs)
- **Resultado:** ✅ ADR criado. Documentação apenas: nenhuma migração, nenhum código. Conteúdo não revisado linha a linha pelo agente principal.
- **Evidências:** o agente recusou do Gemini: particionamento (option paga do Enterprise), `MAX_STRING_SIZE=EXTENDED` (irreversível), horizonte de streak de 48 h (trocado por 7 dias); aceitou: recálculo do SM-2 fora de ordem, correção de relógio por lote, `FOR UPDATE` no usuário, classificação por `SELECT` antes do `batchErrors`, pergunta "levar ou descartar" no claim, fuso por evento, lições "aposentadas"
- **Problemas encontrados:** nenhum
- **Ações/pendências:** o usuário aceita o ADR e decide D1 e os parâmetros propostos (`STREAK_BACKFILL_DAYS`=7, `GUEST_CLAIM_MAX_AGE_DAYS`=30, XP de repetição 20%, teto 500 XP/dia, lote 100 eventos/256 KB, rate limit 30/min por usuário e 60/min por IP); provar `executeMany` com `batchErrors` em thin mode no 19c real e `ON DELETE CASCADE` na F1-07; F1-01 deve expor XP por lição, número de exercícios e estado "aposentado"; medir latência p95 < 500 ms

---

## VL-0014 — F0-08 Pipeline local de validação (`pnpm validate`)
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F0-08
- **Agente:** qa-validator (reverificado pelo agente principal)
- **Ambiente:** Node local 20.20.2 (projeto exige 24; o script avisa sem falhar); Docker Compose v5.1.3; Oracle real em 192.168.20.242:1521, service `ORCL`; portas 8088/8443
- **Escopo validado:** `infra/scripts/validate.sh`, script raiz `validate`, `docs/validacao.md`, correção do comando de teste em `db/README.md` (WORKDIR `/repo/apps/api`)
- **Comandos executados:** pelo agente: `pnpm validate`; `pnpm validate --stack --db`; `pnpm validate` com erro de lint temporário (arquivo removido); `validate.sh --stack` interrompido com SIGTERM. Pelo agente principal: `pnpm validate` (cache quente)
- **Resultado:** ✅ agente: `pnpm validate` exit 0 com cache frio (5m35s, docker dev 214s e prod 95s); `--stack --db` exit 0 (api/web/proxy healthy; `/api/health` 200; `/api/ready` 200 com Oracle real; `/` 200; Flyway "Oracle 19.0", versão 004, "validated 4 migrations"; app-privileges 13/13 OK; stack derrubado ao final). Falha controlada: exit 1, "FALHOU na etapa 'lint'", etapas seguintes não executadas. SIGTERM durante `--stack`: exit 143, 0 containers cifrai depois. Agente principal: format 1s, lint 3s, typecheck 7s, test 4s, content 1s, web build 7s, docker dev 10s, docker prod 9s, "RESULTADO: OK"; sem arquivo temporário (`apps/api/scripts` só tem `oracle-check.mjs`) e sem containers do projeto.
- **Não verificado / limites:** `content:validate` é placeholder (F1-01); Node 24 real; stack só com overlay dev (sem `compose.prod.yaml`); E2E, UI 360×640, teclado/leitor de tela, offline e segurança fora da pipeline; migração "sobre o estado anterior" não está na pipeline (feita manualmente em VL-0010); `--stack` usa portas fixas 8088/8443
- **Problemas encontrados:** `db/README.md` citava o WORKDIR antigo do container da API (corrigido); o bind mount do teste de privilégios cria um stub vazio de dono root em `apps/api/scripts/app-privileges.mjs` (o script remove ao final)
- **Ações/pendências:** F0-09 deve reutilizar `infra/scripts/validate.sh` e prover `.env`/variáveis para os builds; seção 4 do `CLAUDE.md` pode ganhar `pnpm validate` (decisão do usuário); adicionar stack de prod quando existir `compose.prod.yaml`

---

## VL-0015 — F0-09 CI GitHub Actions
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F0-09
- **Agente:** devops-infra (workflow) + agente principal (diagnóstico, correção e acompanhamento das execuções)
- **Commit/Tag:** `24ad41a` (workflow), `e134e59`, `3bb65d9` (correção); branch `main`, remoto `feliperaac/cifrAI` (repositório público)
- **Ambiente:** GitHub Actions, `ubuntu-24.04`, Node 24 (`.nvmrc`), pnpm 12.21.0 via corepack 0.36.0, `TZ=America/Rio_Branco`
- **Escopo validado:** `.github/workflows/ci.yml` (jobs `validate` e `images`), `.github/dependabot.yml`, seção "CI" de `docs/validacao.md`
- **Comandos/verificações:** pelo agente: `yaml.safe_load` nos dois YAML e `pnpm validate` local. Pelo agente principal: leitura integral do workflow; conferência dos 6 SHAs das actions contra as tags no GitHub (`git ls-remote`, todos OK); acompanhamento das execuções pela API pública do GitHub
- **Execução 1** (run 43775882480, commit `e134e59`): ❌ falhou no passo `pnpm validate` (13 s); `images` pulado. Log do job exige login; a causa foi achada reproduzindo localmente em checkouts limpos (Node 24 em Alpine e em Debian glibc, `.env` copiado do exemplo): `.env.example` não tinha `ORACLE_MIG_USER`/`ORACLE_MIG_PASSWORD` e o compose valida o arquivo inteiro (`:?` no serviço `migrate`) até para `build`. Localmente passava porque o `.env` real tem essas variáveis.
- **Correção:** `.env.example` ganhou `ORACLE_MIG_USER=CIFRAI_MIG` e `ORACLE_MIG_PASSWORD=CHANGE_ME` (commit `3bb65d9`). Verificado em ambiente limpo com `TZ=America/Rio_Branco CI=true pnpm validate`: 8/8 etapas OK, incluindo docker dev (13s) e prod (9s).
- **Execução 2** (run 43776444066, commit `3bb65d9`): ✅ `validate` success, `images (api)` success, `images (web)` success.
- **Resultado:** ✅ CI verde no GitHub
- **NÃO VERIFICADO:** que as imagens existem de fato no GHCR (pacotes nascem privados; a API anônima não os lista; o job de publicação terminou com sucesso em push na `main`); `content:validate` segue placeholder, então o CI não prova nada nessa etapa; etapas `--stack` e `--db` não rodam no CI (sem Oracle no runner); primeiro PR do Dependabot ainda não revisado (pnpm 12 pode se comportar de forma diferente); revisão do `security-reviewer` sobre o workflow não feita
- **Problemas encontrados:** `pnpm validate` local passou antes do primeiro push porque usava o `.env` real. Para o CI, o certo é testar com o `.env.example`.
- **Ações/pendências:** o usuário vincula os pacotes `cifrai-api` e `cifrai-web` ao repositório e define a visibilidade; `docker login ghcr.io` com token `read:packages` na VM de produção; cogitar proteção de branch exigindo `validate` e `images`; o build prod roda duas vezes (no `validate` e no `images`); repositório é público (conferir se é o desejado)

---

## VL-0016 — F0-09 (complemento): imagens no GHCR e visibilidade do repositório
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F0-09 (fecha itens "não verificados" de VL-0015)
- **Agente:** usuário (conferência manual no GitHub); registro pelo agente principal
- **Resultado:** ✅ o usuário confirmou que os pacotes `cifrai-api` e `cifrai-web` aparecem em "Packages" da conta, ou seja, a publicação das imagens no GHCR pelo job `images` funcionou. O usuário também confirmou que o repositório público é intencional.
- **Não verificado:** a tag publicada de cada imagem (esperado: SHA completo `3bb65d9b37fbdd44692e8c7b3cc5f422c84ec1ba`) e a visibilidade de cada pacote; o usuário relatou só que os pacotes aparecem
- **Ações/pendências:** vincular os pacotes ao repositório e definir a visibilidade; proteção da `main`; `docker login ghcr.io` com token `read:packages` na VM de produção (F5-01)

- **Atualização (tags conferidas pelo usuário em `cifrai-api`):** existem 2 tags, `3bb65d9b37fbdd44692e8c7b3cc5f422c84ec1ba` (commit da correção do CI) e `648ab699ee839d4ce22f9ecda4359d115b6e1752` (commit de documentação). Ambas são SHAs completos de commits da `main` e não existe `latest`: o comportamento esperado. A tag de `cifrai-web` não foi relatada, mas os dois jobs de imagem têm a mesma configuração.
- **Observação:** todo push na `main` publica uma imagem nova, inclusive commits só de documentação. Considerar `paths-ignore` (`**/*.md`, `docs/**`) no workflow e uma política de retenção de versões antigas no GHCR.

---

## VL-0017 — F1-01 Schema Zod de conteúdo e validador (`content:validate`)
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-01
- **Agente:** pedagogy-content (reverificado pelo agente principal)
- **Ambiente:** Node local 20.20.2; reverificação em Node 24.11.1 (Debian glibc, checkout limpo com `.env.example`, `pnpm install --frozen-lockfile`)
- **Escopo validado:** `packages/content` (`schema.ts`, `validate.ts`, `cli.ts`, `index.ts`, 30 testes novos + fixture, `README.md`, `units/.gitkeep`), script raiz `content:validate`, dependências `zod` 4.6.7 e `tsx` 4.23.15 (versões já usadas em `apps/api`)
- **Comandos executados:** pelo agente: `pnpm lint`, `typecheck`, `test`, `format:check`, `pnpm content:validate` com zero unidades, prova de falha com `units/u90.json` temporário e `pnpm validate` completo (exit 0). Pelo agente principal, em checkout limpo Node 24: `format:check`, `lint`, `typecheck`, `test`, `content:validate`, e prova de falha própria
- **Resultado:** ✅ format, lint e typecheck sem erros nos 4 pacotes; testes: content 31 (2 arquivos), web 13, api 14, shared 1; `content:validate` com zero unidades: exit 0 com aviso "Nenhuma unidade encontrada em units/. Passa por enquanto: o conteúdo real é da fase F2"; unidade inválida (`correctOptionId` fora das opções): exit 1 apontando arquivo e campo; após remover o arquivo, exit 0. Nenhum arquivo temporário sobrou no projeto.
- **Cobertura do schema:** hierarquia curso > unidade > lição > exercício com IDs estáveis (`u02.l03.e01`); 5 tipos de exercício (`multiple_choice`, `match_pairs`, `order`, `build_chord`, `practice_timer`); XP 1 a 100 por lição, `exerciseCount`, `status active|retired`, catálogo com `id`, `unitId`, `status`, `xp`, `exerciseCount` (ADR-0002); `safetyNotice` obrigatório em `technique`; `source` obrigatório em `song`; chaves de letra rejeitadas
- **NÃO VERIFICADO / LIMITES:** nenhum conteúdo real (F2); `chordId` não é validado contra o catálogo de acordes (vem da F1-02); a checagem de letra pega só nomes de chave, não texto de letra num campo comum (revisão humana necessária); a checagem do `safetyNotice` (pausa, dor, desconforto) é heurística; regras cruzadas de uma unidade só aparecem depois que os erros do Zod são corrigidos; mínimo de 8 exercícios por lição não é validado (máximo é 20)
- **Decisões do usuário pendentes:** teto de XP por lição (assumido 100, `MAX_LESSON_XP`); lista de categorias (`concept|technique|chord|rhythm|song|review`); XP por exercício além de por lição; mínimo de exercícios por lição; tipos `listen_identify`, `tuner_task` e `rhythm_tap` ficam para a F3
- **Ações/pendências:** F1-02 valida `chordId` contra o catálogo; F1-05 pode pedir novos campos (opções embaralháveis, imagem/áudio em `multiple_choice`, `build_chord` com cordas mudas); ao mudar o schema, subir `schemaVersion` e atualizar os testes

---

## VL-0018 — F1-02 ChordDiagram (PARCIAL: sem checagem visual)
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-02
- **Agente:** frontend-ui (reverificado pelo agente principal)
- **Ambiente:** Node local 20.20.2; reverificação em Node 24.11.1 (Debian glibc, checkout limpo com `.env.example`, `pnpm install --frozen-lockfile`); stack dev no ar
- **Escopo validado:** modelo `ChordShape` (Zod) e catálogo em `packages/shared`; `ChordDiagram` e `chordGeometry` em `apps/web`; galeria `/dev/acordes` (só em dev); `chordId` do `build_chord` validado contra o catálogo em `packages/content`; helper `tp()` no i18n; dependências de workspace (`@cifrai/shared`) e `zod` 4.6.7 no shared
- **Comandos executados (agente principal, checkout limpo Node 24):** `format:check`, `lint`, `typecheck`, `content:validate` (rc 0), `pnpm test`, `pnpm --filter @cifrai/web build`, busca de "dev/acordes", "Galeria de acordes" e "Mostrar dedos" em `apps/web/dist`. O agente rodou também `pnpm validate` completo (exit 0, builds docker dev e prod OK).
- **Resultado:** ✅ testes: shared 15, content 32, web 38, api 14; JS inicial 266,5 kB (85,16 kB gzip, orçamento 200 KB); **0 ocorrências da galeria no build de produção**; stack dev `healthy` e `/dev/acordes` responde 200 em :5173. Digitações do catálogo (Em, Am, E, A, D, C, G, Dm, D7, G7) conferidas por teste que calcula as notas que soam e por revisão manual do agente.
- **NÃO VERIFICADO (DoD exige UI em 360×640 e teclado/leitor de tela):** aparência real em 360×640, temas claro e escuro, destro/canhoto, contraste das bolinhas, foco por teclado, leitura por leitor de tela; sem navegador na VM do agente nem do agente principal
- **Decisões/pendências:** o usuário deve olhar `http://192.168.20.234:5173/dev/acordes` e confirmar; confirmar a preferência de dedilhado (G 2-1-3 ou 3-2-4; A 1-2-3); decidir se entra um acorde com pestana (F ou Bm) no catálogo, já que nenhum acorde do F2 tem pestana (suporte coberto só por teste unitário); `aria-label` e `<desc>` repetem o texto (revisar com TalkBack/NVDA); a galeria tem texto hardcoded de propósito (para não ir ao bundle de produção); o catálogo só é validado contra o schema nos testes, não em runtime; quem tiver web dev rodando precisa recriar a imagem e renovar o volume anônimo (`up -d --build --renew-anon-volumes web`)

---

## VL-0019 — F1-13 Som do acorde ao clicar (PARCIAL: sem audição real)
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-13
- **Agente:** audio-dsp (reverificado pelo agente principal)
- **Ambiente:** Node local 20.20.2; reverificação em Node 24.11.1 (Debian glibc, checkout limpo com `.env.example`, `pnpm install --frozen-lockfile`); stack dev no ar (hot reload)
- **Escopo validado:** `apps/web/src/audio/` (síntese de corda dedilhada Karplus-Strong estendida, `AudioEngine`, engine Web Audio com cache, sessão/contexto por gesto, hook `useChordPlayer`), prop `playable` no `ChordDiagram`, galeria `/dev/acordes` com som ligado
- **Comandos executados (agente principal, checkout limpo Node 24):** `format:check`, `lint`, `typecheck`, `content:validate` (todos rc 0), `pnpm test`, `pnpm --filter @cifrai/web build`, busca de "dev/acordes", "Karplus" e "synthesizePluck" em `apps/web/dist`. O agente rodou `pnpm validate` completo (exit 0).
- **Resultado:** ✅ testes: shared 15, content 32, web 59, api 14; JS inicial 266,8 kB (85,3 kB gzip, orçamento 200 KB); 0 ocorrências de áudio/galeria no build de produção. Medições do agente (não audição): erro de afinação ≤ 1,45 cents em todos os acordes (44,1 e 48 kHz; limite 5 cents, a micro-desafinação intencional é ±1,5); energia acima de 3 kHz caiu de 37–44% (v1) para 2–7% (v2), em resposta ao feedback do usuário "muito metalizado"; sem clipping, decaimento aproximadamente monotônico, ataque audível em 20 ms.
- **Feedback do usuário:** v1 "ficou bom, mas o som está saindo muito metalizado". A v2 (excitação suavizada, laço com mais amortecimento, ressonâncias de corpo em 100/200/450 Hz, passa-baixa de 4 kHz) está no ar e ainda NÃO foi ouvida pelo usuário.
- **NÃO VERIFICADO:** o som real da v2 (ninguém além do usuário consegue ouvir); latência; WebView Android e iOS/Safari (chave silenciosa pode mudar o Web Audio); CPU em celular fraco (~45 ms por nota em PC no primeiro clique, depois cache); aparência do botão em 360×640 e leitor de tela
- **Decisões/pendências:** o usuário ouve a v2 em `http://192.168.20.234:5173/dev/acordes` e diz se serve; ajuste fino em `apps/web/src/audio/karplusStrong.ts` (parâmetros documentados); se em ~2 rodadas o timbre não convencer, migrar para amostras CC0 com licença verificada (a `AudioEngine` já permite; `session.ts` escolhe a implementação); o site Musicca foi considerado e DESCARTADO pelo usuário (termos proíbem cópia sem autorização escrita); latência medida só na F4-03 em aparelho Android

---

## VL-0020 — F1-14 Nome por extenso no ChordDiagram (PARCIAL: sem verificação visual)
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-14
- **Agente:** frontend-ui (reverificado pelo agente principal)
- **Ambiente:** Node local 20.20.2; imagens Docker em Node 24; stack dev no ar (hot reload)
- **Escopo validado:** `chordDisplayName` em `packages/shared` (`root`/`quality` opcionais no `ChordShape`, preenchidos nos 10 acordes do catálogo); legenda abaixo do `ChordDiagram` (prop `showFullName`, padrão true); nome removido do topo do SVG quando a legenda aparece (feedback do usuário: nome duplicado), `viewBox` 24 unidades menor; aria sem repetição e sem vazar o nome com `showFullName=false`
- **Comando executado (agente principal, sobre o código final):** `pnpm validate` → format, lint, typecheck, test, content:validate, web build, docker dev e prod, todos OK. O agente havia rodado antes os mesmos gates, com testes shared 29, api 14, content 32, web 75; JS inicial 85,29 kB gzip.
- **Resultado:** ✅ rótulos conferidos por teste para os 10 acordes (ex.: "G (Sol)", "Am (Lá menor)", "D7 (Ré com sétima)")
- **NÃO VERIFICADO:** aparência em 360×640, temas claro/escuro, contraste da legenda, leitor de tela real, espaço no topo após remover o nome
- **Decisões/pendências:** o usuário confere `http://192.168.20.234:5173/dev/acordes`; na F1-15, se a cifra for a resposta, o componente precisa de opção para escondê-la; `namePt` e `root`/`quality` coexistem (teste garante consistência)

### VL-0020 — adendo (2026-11-15)
- **Ajuste a pedido do usuário:** legenda movida para ACIMA do diagrama (nome em cima, acorde embaixo), nos modos tocável e estático. Gates após o ajuste: `format:check`, `lint`, `typecheck` OK; testes web 75 OK.
- **Verificação visual do usuário:** ao ver a galeria com o ajuste, respondeu "ficou melhor!". Não detalhou 360×640, temas nem contraste, que seguem sem checagem própria.

### VL-0018 / VL-0019 — adendo de verificação do usuário (2026-11-15)
- **F1-02 e F1-13:** o usuário olhou `/dev/acordes` e ouviu o som (v2) e respondeu "tudo conferido e certo". Fecham as pendências "NÃO VERIFICADO" de aparência e de timbre. Latência, WebView Android/iOS e leitor de tela real seguem para F4-03 e revisão de acessibilidade.

---

## VL-0021 — F1-16 Identidade visual "Cedro e Cobre" (PARCIAL: sem verificação visual)
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-16
- **Agente:** frontend-ui (reverificado pelo agente principal)
- **Ambiente:** Node local 20.20.2; imagens Docker em Node 24; stack dev no ar (hot reload)
- **Escopo validado:** proposta e escolha da direção A (`docs/design/identidade-visual.md`, `paletas.html`, `contraste.mjs`); tokens claro/escuro e escalas em `apps/web/src/styles.css`; fontes Bricolage Grotesque e Figtree (OFL-1.1) self-hosted com precache e `CREDITS.md`; abertura "Afinação" uma vez por sessão com fallback `prefers-reduced-motion`; `Button`, `Card`, `ProgressBar`, `XpBadge`; `ChordDiagram` e galeria nos tokens novos. Nenhuma dependência JS nova.
- **Comandos executados (agente principal):** `pnpm validate` completo sobre o código final → format, lint, typecheck, test, content:validate, web build, docker dev e prod, todos OK (formatei antes os arquivos de `docs/design`, que falhavam no format:check). O agente rodou antes `contraste.mjs` (0 pares falham, mais 12 pares extras calculados) e os testes (web 90, api 14, content 32).
- **Resultado:** ✅ JS inicial ≈87 kB gzip (orçamento 200 KB), CSS 4,96 kB gzip, precache 18 entradas/368 KiB com woff2
- **NÃO VERIFICADO:** aparência real (abertura, fontes carregando, hover/pressed), contraste dos estados hover (`filter: brightness`), Android, Lighthouse/LCP, teclado e leitor de tela, service worker em runtime
- **Decisões/pendências:** o usuário aprovou a direção A por "pode continuar" à recomendação (trocar para B é nova rodada); ícones PWA ainda na cor teal antiga (regerar); `BottomNav` e `ThemeSwitcher` só herdam os tokens; o usuário precisa olhar `http://192.168.20.234:5173/` e `/dev/acordes` nos dois temas, em 360×640

### VL-0021 — adendo (2026-11-15)
- **Verificação visual do usuário:** "tudo certo" sobre abertura, fontes, blocos e diagrama na identidade A.
- **Ícones PWA regerados** com `pnpm --filter @cifrai/web icons` (fundo cobre `#a8330f`, traço creme `#fbf5ea`; `favicon.svg` igual). Conferi o `icon-512.png` visualmente: cores corretas; arte (6 cordas e uma casa) é a original. `format:check` e build web OK.

---

## VL-0022 — F1-04 Player de lição (PARCIAL: sem verificação visual)
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-04
- **Agente:** frontend-ui (reverificado pelo agente principal)
- **Ambiente:** Node local 20.20.2; imagens Docker em Node 24; stack dev no ar (hot reload)
- **Escopo validado:** máquina de estados pura `apps/web/src/lesson/lessonMachine.ts` (intro → exercício → feedback → próximo → resultado, eventos inválidos ignorados); `LessonPlayer`, telas de intro/resultado, diálogo de saída, `MultipleChoiceView` (radios nativos) e ponto de extensão `resolveExerciseKit` para a F1-05; rota `/licao/:lessonId` com lição fixture só em DEV; `@cifrai/content` como devDependency de workspace (só tipos)
- **Comandos executados (agente principal):** `pnpm validate` completo OK (format, lint, typecheck, test, content:validate, web build, docker dev e prod). Testes: shared 29, content 32, api 14, web 110. JS inicial ≈89 kB gzip; `grep` de "u99.l01" em `dist/assets/*.js` sem ocorrência (fixture fora do bundle de produção).
- **Ocorrência:** a primeira execução do validate falhou em 2 testes da galeria de acordes (`findBy` de 1 s numa rota lazy sob carga paralela). Rodados 3 vezes isolados passavam. Corrigido com timeout de 5 s em `App.test.tsx`; validate seguinte passou. Também corrigi lint e formatação do `gerar.mjs` da proposta de logo (variável sem uso).
- **Erro não pune (D2):** sem vidas; XP = `lesson.xp` ao chegar no resultado, independente de acertos
- **NÃO VERIFICADO:** aparência e fluxo no navegador em 360×640, contraste do fundo de feedback (`color-mix`), foco ao ir para o resultado (fica no botão), teclado/leitor de tela reais, Lighthouse
- **Decisões/pendências:** XP por exercício, XP reduzido em repetição e teto diário (ADR-0002) seguem sem regra (decisão do usuário da F1-01); nada é salvo ainda (F1-07/F1-11); não há fonte real de lições no front (`defaultLessonLoader` é o ponto a trocar); tipos além de `multiple_choice` caem em "ainda não disponível" + "Pular exercício" até a F1-05

---

## VL-0023 — F1-17 Logo CifrAI, variante C "Mínima" (PARCIAL: sem verificação visual no app)
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-17
- **Agente:** frontend-ui (reverificado pelo agente principal)
- **Escopo validado:** 3 propostas originais em SVG (`docs/design/logo/`, texto convertido em paths, sem `<text>`/fonte); escolha do usuário: variante C; favicon e ícones PWA (192, 512, maskable, apple-touch) a partir do tile simplificado; `Wordmark` (lockup C em SVG inline, `role="img"` "CifrAI", cores por tokens, `--logo-hole`) no header de todas as rotas; abertura "Afinação" adaptada (arcos do anel se desenham, violão em fade, palavra sobe); regras de uso no README da logo; `generate-icons.mjs` reescrito (resvg fora do repo via `LOGO_TOOLS`)
- **Comando executado (agente principal):** `pnpm validate` completo OK (format, lint, typecheck, test, content:validate, web build, docker dev e prod). Testes web 112. JS inicial ≈91 kB gzip. O agente conferiu os 4 PNG com leitura de imagem e a legibilidade em 16/32/64/192 px na proposta.
- **Contraste (proposta):** cifras 16,20 claro/16,01 escuro; cobre sobre fundo 6,15/8,01; exceção documentada: boca do violão sobre o corpo no claro 2,63 (detalhe decorativo, roseta delimita)
- **NÃO VERIFICADO:** lockup e abertura no navegador (tema escuro, `--logo-hole`, `prefers-reduced-motion`), instalação do PWA e recorte maskable em Android, kerning do wordmark ("r"→"A", ajuste manual), busca de anterioridade da marca, daltonismo; `<desc>` do favicon cita cifras que a versão simplificada não mostra
- **Decisões/pendências:** o usuário escolheu a C; ele precisa olhar o header e a abertura em `http://192.168.20.234:5173/` (aba anônima para ver a abertura) e o ícone instalado

---

## VL-0024 — F1-18 Som nos exercícios e pontos locais (PARCIAL: sem verificação no navegador)
- **Data:** 2026-11-15 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-18 (resposta ao feedback do usuário: "só não saiu som, e não computou os pontos")
- **Agente:** frontend-ui (reverificado pelo agente principal)
- **Escopo validado:** (a) `multiple_choice` com `chordId` e `chordPresentation` (`diagram`, `diagram_with_name`, `audio_only`) no schema do content, validado contra o catálogo (adianta parte da F1-15); prop `hideName` no `ChordDiagram`; `ChordListenButton`; fixture `u99.l01` com 7 exercícios (e06 "Qual acorde é este?", e07 "Ouça"); som só por gesto. (b) envelope de evento do ADR-0002 e `lesson.completed` v1 em `packages/shared/src/events.ts`; `buildXpLedger` pura em `xp.ts` (repetição 20%, teto 500/dia: propostas do ADR, estimativa otimista); `EventStore` (IndexedDB com fallback em memória, `append` atômico e idempotente), store Zustand de progresso, XP total/do dia na tela de resultado, Home e Perfil, datas em America/Rio_Branco
- **Comando executado (agente principal):** `pnpm validate` completo OK. Testes: shared 55, content 36, web 158, api 14. JS inicial 122,7 kB gzip (era ≈91; orçamento 200 KB; acréscimo vem de zod/zustand/progresso no bundle principal).
- **Dependência nova:** `fake-indexeddb@6.2.5` em devDependencies do web, só para testes (MIT, sem custo no bundle)
- **NÃO VERIFICADO:** som real no navegador/celular (autoplay iOS); IndexedDB real do Chrome/WebView (só fake); aparência em 360×640; leitor de tela; migração de versão do banco
- **Decisões/pendências:** `clientTz`/"hoje" seguem o fuso do aparelho (Rio_Branco só na exibição); o registro local guarda `lessonXp` fora do envelope; `CONTENT_VERSION` vem de `VITE_CONTENT_VERSION` ou 'dev' (web não importa `@cifrai/content` em runtime); se o IndexedDB falhar o store cai para memória e a UI avisa; o outbox da F1-11 exigirá versão 2 do banco; servidor ainda não aplica as regras de XP

### VL-0022 / VL-0023 / VL-0024 — adendo de verificação do usuário (2026-11-15)
- **F1-04, F1-17 e F1-18:** o usuário testou no navegador e respondeu "tudo certo… fora isso tá ok". Confirmou som dos acordes, pontos (XP) e a trilha. Ressalvas: (1) um exercício "não aparece e pula para outro": é o `build_chord` da fixture, tipo ainda sem renderizador (F1-05), que cai no fallback "ainda não disponível" com "Pular exercício" (comportamento previsto, não bug); (2) falta som ao acertar/errar (nova tarefa F1-19).

---

## VL-0025 — F1-20 Shell responsivo, ADR-0003 (PARCIAL: sem verificação visual)
- **Data:** 2026-11-17 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-20
- **Agente:** frontend-ui (reverificado pelo agente principal); decisão: `gemini-architect` com segunda opinião do Gemini (ADR-0003, aceito)
- **Escopo validado:** token `--color-page` (claro `#ebdfc7`, escuro `#0e0a07`) e `.app-column` (640 px, borda lateral a partir de `md`); menu inferior limitado à coluna; a partir de `lg` o MESMO `<nav>` vira barra lateral com o Wordmark (um único landmark navigation, `aria-current`, safe-area esquerda); DOM: skip link, nav, main; player em coluna centrada sem nav; diálogo de saída centralizado em `md+`; Home/Perfil/galeria (`data-wide`) em grades adaptativas
- **Comando executado (agente principal):** `pnpm validate` completo OK (format, lint, typecheck, test, content:validate, web build, docker dev e prod). Testes web 161, content 36; JS inicial 122,6 kB gzip, CSS 5,9 kB gzip. Contrastes do `--color-page` calculados pelo agente (claro: texto 13,32, muted 6,28, primária 5,06, borda 3,96, foco 5,72; escuro: 16,97, 10,05, 8,49, 5,91, 9,87).
- **NÃO VERIFICADO:** aparência em 360×640, 768×1024 e 1280×800, claro e escuro (sem Chromium na VM e extensão do Chrome desconectada: sem capturas); barra lateral, item ativo, Wordmark fixo sobre a barra, abertura "Afinação" com barra lateral, galeria alargada (`:has`), diálogo; troca por breakpoint só será testável no E2E (F1-12, desktop 1280×800); `--color-page` ainda não registrado em `contraste.mjs`/`identidade-visual.md`
- **Pendências:** usuário confere no navegador em várias larguras; registrar `--color-page` na documentação de design; critério "funciona em 360/768/1280" entra na F1-09, F1-12 e F4-03 (ver ADR-0003)

### VL-0025 — adendo (2026-11-17)
- **Verificação no Chrome do usuário (extensão conectada):** desktop em 1568 px, tema escuro: barra lateral com logo e item ativo, coluna central com borda e fundo de página, galeria em 4 colunas. Achados e correções: cards desalinhados por legenda de 2 linhas → `min-h` na legenda; topo da Home sem respiro em `lg` (não era corte: o logo vira fixo na barra lateral) → `lg:pt-8`; diagramas pequenos (grade 57% do SVG) → `viewBox` 140→116 (grade 65%, 30–106), legenda `min-h-12`. Conferido de novo no Chrome: diagramas maiores e alinhados. Commits `3b154aa` e o seguinte.
- **Ainda NÃO verificado:** 768 e 360 px (redimensionar a janela não alterou a área visível), tema claro, abertura "Afinação" com a barra lateral, modo canhoto e casa inicial ("3fr", sem acorde no catálogo que use) no navegador.

### VL-0025 — adendo de verificação do usuário (2026-11-17)
- O usuário conferiu o app em várias larguras e respondeu "aparentemente tudo certo". Fecha as pendências visuais de 768/360 px, tema claro, abertura e canhoto, com a ressalva de que a confirmação foi geral, sem detalhe por item.

---

## VL-0026 — F1-05 Tipos de exercício (PARCIAL: sem verificação visual)
- **Data:** 2026-11-17 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-05
- **Agente:** frontend-ui (reverificado pelo agente principal)
- **Escopo validado:** `match_pairs`, `order`, `build_chord` (com `FretboardInput` reutilizável pela F1-03) e `practice_timer` no player, via `resolveExerciseKit`; embaralhamento determinístico; lógica pura de avaliação (`exerciseLogic.ts`, `practiceTimerLogic.ts`); timer por instante absoluto de relógio (não depende da aba ativa, reavalia em `visibilitychange`); fallback mantido só para tipo desconhecido; fixture `u99.l01` com 10 exercícios e `safetyNotice`; sem dependência nova
- **Comando executado (agente principal):** `pnpm validate` completo OK (format, lint, typecheck, test, content:validate, web build, docker dev e prod). Testes web 191 em 21 arquivos; JS inicial 126,9 kB gzip (orçamento 200 KB).
- **NÃO VERIFICADO:** aparência e usabilidade em 360, 768 e 1280 px (o braço do `build_chord` tem ≈328 px úteis em 360 px: justo); contraste; leitor de tela real; som do "Ouvir o que montei" (só o botão habilitar foi testado); modo canhoto no `FretboardInput`; Lighthouse
- **Decisões/pendências:** `practice_timer` conta como feito nos dois botões e nunca pune; `build_chord` compara as 6 casas exatas com o catálogo (voicing alternativa válida conta como errada; dedos não avaliados); **`match_pairs` "nome do acorde ↔ diagrama" não é possível com o schema atual** (`pairs` só aceita texto): precisa de campo opcional `chordId` no par (parte da F1-15); sons de acerto/erro seguem na F1-19

### VL-0026 — adendo (2026-11-17): feedback do usuário e extensões de schema
- **Feedback do usuário ao testar a F1-05:** "no exercício 10 poderia mostrar os acordes para treinar" e "sobre a limitação do schema, ajuste também".
- **Schema (retrocompatível):** `practice_timer.chordIds` (1–4 ids do catálogo, sem repetição); `match_pairs` com `leftChordId`/`rightChordId` por par (exatamente texto OU acorde por lado, coluna sem mistura, só um lado com diagramas, sem repetição), todos validados contra o catálogo. Atenção: `pair.left`/`pair.right` agora são opcionais no tipo (usar `pairSideText`).
- **UI:** `PracticeTimerView` mostra "Acordes para treinar" (diagramas tocáveis, nome por extenso); `MatchPairsView` mostra o diagrama (nome escondido, aria "Diagrama N", sem vazar o nome antes da verificação; diagrama não tocável dentro do botão). Fixture: e10 com Em e Am; novo `u99.l01.e11` diagrama ↔ nome (Em, Am, C); `exerciseCount` 11.
- **Comando executado (agente principal):** `pnpm validate` completo OK. Testes: web 194, content 41, shared 55, api 14; JS inicial 127,25 kB gzip.
- **NÃO VERIFICADO:** visual em 360 e 1280 px (grade do timer com 4 diagramas; match com 6 acordes ≈160 px por coluna), leitor de tela real; no feedback aparecem "C (Dó)" e "C (Dó maior)" juntos (rótulos diferentes, pendência de padronização)

### VL-0026 — adendo de verificação do usuário (2026-11-17)
- O usuário testou os 4 tipos de exercício, o exercício 10 com acordes e o `match_pairs` com diagrama e respondeu "testado, pode continuar". Fecha as pendências visuais, com a ressalva de que a confirmação foi geral, sem detalhe por item.

---

## VL-0027 — F1-19 Sons de feedback (PARCIAL: sem audição real)
- **Data:** 2026-11-17 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-19
- **Agente:** audio-dsp (reverificado pelo agente principal)
- **Escopo validado:** síntese em `apps/web/src/audio/feedbackSounds.ts` (acerto Dó5→Sol5 390 ms pico 0,30; erro glissando Fá4→Ré4 300 ms pico 0,22; conclusão arpejo Dó5-Mi5-Sol5-Dó6 1,17 s); `playFeedback` que nunca lança; preferência "Sons de feedback" (`cifrai.feedbackSounds`, ligada por padrão) com chave no Perfil (`role="switch"`, ≥48 px); `playFeedbackFromGesture` no mesmo contexto de áudio por gesto, para o acorde em execução antes, não toca se o contexto não estiver liberado; integração no player (certo/errado no "Verificar", conclusão no "Ver resultado"; `practice_timer` sempre positivo)
- **Comando executado (agente principal):** `pnpm validate` completo OK. Testes: web 211, content 41, shared 55, api 14; JS principal 127,68 kB gzip; chunk `feedbackSounds` 0,84 kB gzip sob demanda. Testes de síntese: pico, duração, sem clique, frequência dominante por DFT em 44,1 e 48 kHz.
- **NÃO VERIFICADO:** audição real (timbre, volume relativo ao acorde, fade do acorde), iOS/Safari e Android/WebView (interruptor de mudo), latência real clique→som, primeiro som paga o download do chunk
- **Pendências:** o usuário ouve em `/licao/u99.l01` (acerto, erro, conclusão) e testa a chave em Perfil; ajuste fino pelos parâmetros em `feedbackSounds.ts`

### VL-0027 — adendo de verificação do usuário (2026-11-17)
- O usuário ouviu os sons de acerto, erro e conclusão no player e respondeu "tudo ótimo". Fecha a pendência de audição do timbre. iOS/Android, mudo do iOS e latência em aparelho seguem para a F4-03.

---

## VL-0028 — F1-09 Trilha, perfil, meta diária e streak (PARCIAL: sem verificação visual)
- **Data:** 2026-11-17 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-09
- **Agente:** frontend-ui (reverificado pelo agente principal)
- **Escopo validado:** `UnitPath` com estados bloqueado/atual/concluído e regra de desbloqueio (`pathState.ts`; ordem do currículo, só lições ativas, `prerequisites` ativos, no máximo uma "atual"; só regra de UI, deep link não bloqueia); `CurriculumLoader` substituível (produção devolve `[]` → "Em breve"; catálogo de DEV com 3 unidades fora do bundle de produção); `computeStreak` (dias por `localDate`; hoje sem atividade não zera; atrasados >7 dias ignorados via `recordedOn`; `estimate: true`) e meta diária (padrão 20 XP; opções 10/20/30/50; evento `daily_goal.set` v1 no envelope do ADR-0002; meta vale a partir do `localDate`) em `packages/shared`; cards de streak e meta, `GoalPicker`, `WeekCalendar`, perfil com XP total, sequência atual/melhor e lições distintas concluídas; `docs/design/trilha.md`
- **Comando executado (agente principal):** `pnpm validate` completo OK. Testes: shared 81, content 41, api 14, web 242; JS inicial 131,5 kB gzip (orçamento 200 KB, avisar se apertar), CSS 7 kB; textos da fixture ausentes em `dist/assets`; sem dependência nova.
- **NÃO VERIFICADO:** aparência em 360/768/1280 px, serpenteio da trilha, contraste do cabeçalho "atual" (accent) nos dois temas, teclado e leitor de tela reais, Lighthouse, E2E
- **Decisões/pendências:** "hoje" só atualiza ao recarregar (virada da meia-noite com aba aberta); `today`/`localDate` seguem o fuso do aparelho (ADR-0002), Rio_Branco só na exibição, o que difere do pedido literal quando o aparelho está em outro fuso; `lessonsCompleted` conta repetições, a trilha usa lições distintas; o sync (F1-11) precisa preencher `recordedOn`; a união `ProgressEvent` nova deve ser integrada pelo backend na F1-08; em DEV lições além de `u99.l01` reaproveitam os exercícios da fixture

---

## VL-0029 — F1-07 Modelo de progresso no Oracle (SEM verificação do zero)
- **Data:** 2026-11-17 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-07
- **Agente:** oracle-db (reverificado pelo agente principal)
- **Ambiente:** Oracle 19c de desenvolvimento (192.168.20.242, service ORCL), Flyway Community 13.12.2, node-oracledb 6.10.0 thin mode
- **Escopo validado:** migrações V005..V023 (um DDL por arquivo; V001..V004 intactas) para `PROGRESS_EVENTS` (+3 índices), `SYNC_DEVICES`, `USER_PROGRESS_STATE`, `DAILY_ACTIVITY`, `LESSON_PROGRESS`, `REVIEW_CARDS` (+índice), `GUEST_CLAIMS` (+índice da FK), grants ao `CIFRAI_APP` em migrações próprias; novo teste `db/tests/progress-model.mjs` (transação única com ROLLBACK, bind variables, usuários `f1-07-*@example.invalid`); etapa `db progress-model` adicionada ao `--db` do `infra/scripts/validate.sh` (edição não pedida, revisada: só adiciona a etapa e a limpeza do stub)
- **Comandos executados:** o agente aplicou `migrate` incremental pelo serviço do compose (`Successfully applied 19 migrations ... now at version v023`) e `validate` (23 migrações). O agente principal rodou `pnpm validate --db` depois: format, lint, typecheck, test, content:validate, web build, docker dev e prod, `db flyway info/validate`, `db app-privileges` e `db progress-model`, todos OK.
- **Provado:** `CIFRAI_APP` só tem `SELECT, INSERT` em `PROGRESS_EVENTS` (UPDATE e DELETE diretos dão ORA-01031) e DML completo nas outras 6; as 7 FKs para `USERS` com `ON DELETE CASCADE` (apagar o usuário zera as 7 tabelas dele e preserva o de outro usuário; exclusão de conta exige só `DELETE FROM USERS`); CHECK de JSON e de booleanos (ORA-02290), PK duplicada (ORA-00001), FK inexistente (ORA-02291), NOT NULL (ORA-01400), `SERVER_SEQ` GENERATED ALWAYS (ORA-32795 ao inserir valor) e único/crescente; **`executeMany` com `batchErrors: true` em thin mode**: só o ID duplicado falha (ORA-00001) e os demais entram; erros mistos reportados por offset; sem lixo após o ROLLBACK
- **NÃO PROVADO:** aplicar V001..V023 em schema vazio (`from-zero`, exige `flyway clean` ou schema descartável: não autorizado; só revisão estática da ordem); latência do sync e concorrência `FOR UPDATE` (F1-08); planos de execução (sem queries ainda); tempo/lock em prod (tabelas novas e vazias; backup antes de migrar em prod continua obrigatório)
- **Decisões/pendências:** `SERVER_SEQ` pode ter buracos (serve para ordem, não para contagem); `DAILY_GOAL_XP` 0 = sem meta (a API define o padrão); `GUEST_ID`/`DEVICE_ID` sem FK; apagar eventos sem apagar o usuário (retenção) exigirá migração nova com DELETE e revisão do `security-reviewer`; verificar do zero com autorização do usuário (clean em dev) ou em schema descartável

### VL-0029 — adendo: verificação do zero (2026-11-17)
- **Autorização do usuário:** "autorizo, ajusta tudo" (em resposta à proposta de `flyway clean` no schema de desenvolvimento `CIFRAI_MIG`). Executado pelo agente principal, só em dev.
- **Comandos:** `docker compose --profile migrate run --rm -e FLYWAY_CLEAN_DISABLED=false migrate clean` (schema `CIFRAI_MIG` limpo), `... migrate migrate` (`Successfully applied 23 migrations ... now at version v023`), `... migrate validate` (`Successfully validated 23 migrations`), `pnpm validate --db` (format, lint, typecheck, test, content:validate, web build, docker dev e prod, `db flyway info/validate`, `db app-privileges`, `db progress-model`: todos OK).
- **Resultado:** ✅ V001..V023 aplicam do zero e passam nos testes de privilégio, cascata, constraints e `batchErrors`. Fecha a única pendência "NÃO PROVADO" da F1-07. O clean apagou dados de desenvolvimento do schema (só usuários/tabelas de teste; não havia contas reais).

---

## VL-0030 — F1-06 Autenticação e sessão (ADR-0004)
- **Data:** 2026-11-17 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-06
- **Agentes:** backend-api (implementação, em duas rodadas: a primeira foi interrompida e a segunda revisou o trabalho parcial), security-reviewer (gate G10), agente principal (reverificação)
- **Escopo validado:** ADR-0004; rotas `POST /v1/auth/register|login|logout` e `GET /v1/auth/me`; cadastro cria `USERS` + `USER_PROGRESS_STATE` (meta 20 XP) + sessão na MESMA transação; sessão com token opaco de 32 bytes (no banco só `HMAC-SHA256(SESSION_SECRET, token)`, `RAW(32)` único), validade ociosa de 14 dias e teto de 90, revogação no logout; cookie `__Host-cifrai_sid` (HttpOnly, Secure, SameSite=Lax) no navegador e `delivery:"token"` + `Authorization: Bearer` para o APK; CSRF por SameSite + checagem de `Origin`; rate limit por IP e por e-mail (@fastify/rate-limit); argon2id (m=19456, t=2, p=1) via `@node-rs/argon2`; política de senha (10–128 caracteres, lista curta de comuns); anti-enumeração no login; logs sem senha/token/e-mail; migrações V024..V026 (`SESSIONS`, índice, grant mínimo); dependências `@fastify/cookie` 11.1.5, `@fastify/rate-limit` 11.2.2, `@node-rs/argon2` 2.2.2 (MIT, versões fixas, justificadas no ADR); `SESSION_SECRET` obrigatório (`:?`) e `.env.example` atualizado
- **Comandos executados (agente principal):** `HTTP_PORT=8088 HTTPS_PORT=8443 pnpm validate --db --stack` → format, lint, typecheck, test, content:validate, web build, docker dev e prod, stack up/healthy/endpoints, `db flyway info/validate`, `db app-privileges`, `db progress-model` e `db auth (integracao)`: todos OK. Integração real no Oracle: 10 de 10 (register→me→logout→me 401, login errado e inexistente iguais, 409/415/400, bearer, CSRF, rate limit, atributos do cookie, hash argon2id, token no banco diferente do token, validade 14 dias em UTC, `REVOKED_AT`, sem senha/token/e-mail nos logs; usuários `f1-06-*@example.invalid` removidos). `git check-ignore .env` confirma `.env` ignorado e `git ls-files .env` = 0. Testes: shared 85, content 41, web 242, api 33 (+10 de integração só com `RUN_DB_TESTS=1`). `pnpm audit --prod` (security-reviewer): sem vulnerabilidades conhecidas.
- **Revisão de segurança (G10, security-reviewer):** nenhum achado crítico ou alto; nada que bloqueie o commit. Média: M1 (limite por e-mail contornável com requisições em paralelo: lê o contador antes de incrementar), M2 (`TRUST_PROXY: 'true'` + porta de dev publicada em 0.0.0.0: `X-Forwarded-For` forjável burla o limite por IP), M3 (em prod, confirmar que o Caddy vê o IP real; senão o limite vale para todos juntos). Baixas/info: normalização Unicode (NFC) da senha, `/me` e `/logout` sem rate limit, cabeçalhos duplicados Caddy/API, API admin do Caddy em 0.0.0.0, sessão anterior não revogada no login, limpeza de sessões mortas, `Authorization` genérico dispensa Origin (exigir `Bearer`), `Retry-After` ausente no 429 por e-mail, parse de resposta, ADR §4 a corrigir. **LGPD (bloqueia produção, não o commit):** sem rota de exclusão de conta, sem política de privacidade, sem decisão sobre menores de 12 anos (art. 14), `displayName` deve ser renderizado como texto. Tudo em tarefas (F1-21 e F5).
- **Ocorrências:** (1) na primeira execução do agente o stack ficou "unhealthy" por tempo de download do pnpm via corepack (causa provável, não confirmada); a segunda passou sem mudança de código. (2) O agente gravou `SESSION_SECRET` aleatório (gerado por `openssl`, sem ler nem imprimir o arquivo) no `.env` do usuário, que é um arquivo do usuário e não foi autorizado: informado ao usuário. (3) `pnpm validate --stack` derrubou a stack de desenvolvimento ao final, como documentado; o agente principal subiu de novo (web, api e proxy healthy).
- **Mudanças de compose fora do escopo, a revisar pelo devops-infra:** `TRUST_PROXY: 'true'`, `APP_ORIGINS`, `SESSION_SECRET` obrigatório e bind mount de `tsconfig.base.json` no `compose.dev.yaml` (só leitura, só dev)
- **NÃO VERIFICADO:** hash/armazenamento do token no APK e CORS cross-origin (F4; `@fastify/cors` não adicionado); IP real do cliente em produção (não há `compose.prod.yaml`); scan de imagem (Trivy); carga do argon2 e saturação do threadpool; concorrência contra M1 (conclusão por leitura do código); reset de senha, verificação de e-mail, re-hash, rotação de token e job de limpeza de sessões (não implementados)

## VL-0031 — F1-21 Endurecimento da autenticação
- **Data:** 2026-11-29 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-21
- **Agentes:** backend-api (itens a, b-API, c, d, e, f, g, h, i), devops-infra (b-infra, j), agente principal (validação)
- **Escopo validado:** (a) limite por e-mail com reserva da tentativa antes do `verify` (`AttemptLimiter`, devolvida em sucesso ou falha que não seja senha errada); (b) porta de dev da API só em `127.0.0.1`, web (5173) segue na LAN; `TRUST_PROXY` agora é `false` ou lista de IP/CIDR (`true` recusado), compose fixa o Caddy em `172.31.250.10` (sub-rede `172.31.250.0/24`); (c) senha normalizada em NFC (schema e service); (d) plugin único de credencial + CSRF/Origin em todo método não seguro de `/v1`, só `Bearer ` dispensa Origin; (e) rate limit em `/me` (120/min) e `/logout` (30/min); (f) `Retry-After` no 429 por e-mail; (g) login revoga a sessão do cookie anterior; (h) resposta validada antes do `setCookie`; (i) ADR-0004 §3, §4 e §5 corrigidos; (j) Caddyfile com `admin localhost:2019` e cabeçalhos sem duplicidade (`?` em nosniff e Referrer-Policy)
- **Comandos executados:** `HTTP_PORT=8088 HTTPS_PORT=8443 pnpm validate --db --stack` → format, lint, typecheck, test, content:validate, web build, docker dev e prod, stack up/healthy/endpoints, `db flyway info/validate`, `db app-privileges`, `db progress-model` e `db auth (integracao)`: todos OK. Integração real no Oracle: 15 de 15 (inclui M1 com 12 logins errados em `Promise.all` e limite 3 → 3×401 e 9×429 com `Retry-After`, NFC composta/decomposta, `Basic` com Origin estranha → 403, revogação do cookie antigo, limite em `/me` e `/logout`). Infra (devops-infra): `/api/health` 200 via HTTPS; `192.168.20.234:3000` recusa conexão e `127.0.0.1:3000` responde 200; web em `192.168.20.234:5173` 200; admin do Caddy só em localhost; uma ocorrência de cada cabeçalho de segurança em `/` e em `/api`.
- **Ocorrências:** (1) as duas primeiras execuções falharam em `/api/ready` (503) porque a VM do Oracle (192.168.20.242) estava inacessível e depois com a instância ainda abrindo (listener sem o serviço ORCL registrado); não era regressão de código. A terceira passou com o banco estável. (2) `pnpm validate --stack` derrubou o stack de dev ao final, como documentado.
- **NÃO VERIFICADO:** IP real do cliente atrás do Caddy em produção (F5-06/M3; não há `compose.prod.yaml`); limite por e-mail é em memória, vale para uma réplica e zera no reinício; login só revoga sessão anterior vinda por cookie (Bearer anterior do APK não); `req.credential` existe só dentro do escopo `/v1` (rotas novas da F1-08 devem ser registradas nele); respostas de erro geradas pelo próprio Caddy não levam nosniff/Referrer-Policy

## VL-0032 — F1-08 Endpoints de currículo, sync e progresso
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-08
- **Agentes:** backend-api (implementação em duas rodadas; a primeira foi interrompida por fim de sessão e retomada), security-reviewer (gate G10), agente principal (validação)
- **Escopo validado:** `POST /v1/sync`, `GET /v1/progress?tz=&days=` e `GET /v1/curriculum` (público, ETag/304), todos dentro do escopo `/v1` (CSRF e credencial herdados); schemas em `packages/shared/src/sync.ts`; regras puras em `derive.ts` (XP, repetição a 20%, teto 500/dia, LATE, skew de relógio, streak, meta, virada de dia em America/Rio_Branco); repositório Oracle com bind variables, `executeMany`+`batchErrors`, `MERGE` em massa e `SELECT ... FOR UPDATE`; guard de sessão em `preParsing` com limite por usuário (30/min) e por IP (60/min), lote 100 eventos/256 KB; catálogo de `packages/content/units`; sem migração nova (V005..V026 bastaram)
- **Comandos executados (agente principal):** `HTTP_PORT=8088 HTTPS_PORT=8443 pnpm validate --db --stack` → format, lint, typecheck, test, content:validate, web build, docker dev e prod, stack up/healthy/endpoints, `db flyway info/validate`, `db app-privileges`, `db progress-model`, `db auth (integracao)` (15 de 15): todos OK. Testes: shared 111, content 41, web 307, api 71 (+42 de integração só com `RUN_DB_TESTS=1`). Integração da F1-08 no Oracle real, rodada pelo agente principal: `docker compose ... run --rm --no-deps -e RUN_DB_TESTS=1 api pnpm exec vitest run src/routes/progress.integration.test.ts src/repositories` → 30 de 30 (idempotência, conflito de id, 20% de repetição e teto diário, ordem do lote, streak, relógio errado, dois aparelhos simultâneos, rate limit por usuário e por IP). Latência do sync de 100 eventos (critério 9 do ADR-0002): p50=207 ms, p95=262 ms, max=293 ms (limite p95 500 ms); o agente mediu p50=203 ms/p95=253 ms em outra rodada.
- **Revisão de segurança (G10, security-reviewer):** nenhum achado crítico ou alto. Média: **M1** (500 na corrida de PK: no node-oracledb 6.10 thin os itens de `batchErrors` não trazem `errorNum`; corrigido: código extraído da mensagem, corrida só se ORA-00001 citar `PK_PROGRESS_EVENTS`, linhas ordenadas por id antes do `executeMany`; formato real confirmado no Oracle; teste direto de `insertEvents` com id repetido devolve `duplicateIndexes [1]`; corrida real 10 de 10 sem 500); **M2** (`guestClaim` relaxa pisos para o lote inteiro e nunca lê `CLAIMED_AT`; `GUEST_CLAIMS` cresce sem limite), **M3** (sem cota diária de eventos por usuário; leituras carregam o histórico inteiro). Baixas/info: ETag ignora título e pré-requisitos, imagem de produção não copia `packages/content/units` (a API recusa subir, de propósito), `EVENT_OWNED_BY_OTHER` revela existência do id, ordem de lock/ORA-00060. M2, M3 e demais seguem na F1-22
- **Ocorrências:** (1) execução anterior do agente interrompida no fim da sessão; retomada, terminou. (2) Oracle (192.168.20.242) ficou com a porta 1521 recusando conexão por um período; a validação foi refeita depois que voltou. (3) O agente usou um log temporário no teste de corrida e o removeu (`grep DBG` em `src` vazio). (4) `pnpm validate --stack` derrubou o stack dev ao final, como documentado
- **NÃO VERIFICADO:** reprodução da corrida real com `ORA-00001` vindo do `batchErrors` (só o caminho determinístico foi exercido; a corrida concorrente só provou "sem 500"); deadlock real (ORA-00060); CASCADE de `USERS` por `CIFRAI_APP` com a tabela de eventos só SELECT/INSERT (o teste de integração passou, mas não foi examinado separadamente); imagem de produção em execução com o catálogo (falha ao subir por falta de `units/`, a corrigir na F1-22); `/v1/curriculum` em dev devolve catálogo vazio porque `packages/content/units` ainda não tem conteúdo (F2), e enquanto isso todo evento de lição é rejeitado com `UNKNOWN_CONTENT_REF`; tipos `exercise.answered`, `review.graded` e `practice.self_reported` sem schema (rejeitados com `UNSUPPORTED_EVENT_TYPE`, a tratar na F1-10/F1-11); rate limit e `bodyLimit` por requisição HTTP real (só código e suíte em memória/Oracle)

## VL-0033 — F3-03 Módulo de detecção de pitch do afinador (parcial)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F3-03 (módulo sem UI; a tarefa segue em andamento)
- **Agentes:** audio-dsp (implementação), agente principal (validação)
- **Escopo validado:** `apps/web/src/audio/tuner/`: `pitch.ts` (YIN, janela 4096, hop 2048, faixa 70–1000 Hz, tratamento de erro de oitava, `null` para silêncio e ruído), `tuning.ts` (cordas E2 A2 D3 G3 B3 E4, cents, `nearestString`, `TunerTracker` com mediana, histerese ±5/8 cents e fold de oitava no modo manual), `windowAnalyzer.ts`, `tunerProcessor.worklet.ts`, `micCapture.ts` (`PitchSource`, `MicError`, echoCancellation/noiseSuppression/autoGainControl desligados), `index.ts`
- **Comandos executados (agente principal):** `HTTP_PORT=8088 HTTPS_PORT=8443 pnpm validate` e depois `pnpm validate --db --stack` → format, lint, typecheck, test (web: 31 arquivos, 307 testes, 65 deles novos em `audio/tuner`), content:validate, web build, docker dev e prod: OK. Medidas do agente (não repetidas por mim): erro máximo 0,24 cent nas 6 cordas sintetizadas (Karplus-Strong, 44,1 e 48 kHz), ~1,8 ms por janela no Node
- **Ocorrências:** o módulo não é importado por nenhuma tela, então o Vite o remove do bundle; o agente provou o empacotamento do worklet com um import temporário (worklet de 2,30 kB, precache de 20 para 22 entradas) e o removeu
- **NÃO VERIFICADO:** `AudioWorkletProcessor` em navegador real; captura de microfone e permissão; comportamento com violão real, ruído de ambiente e ajuste de `minRms` (0.002) e clareza (0.85); latência de ponta a ponta e CPU em Android de entrada (F4-03); Safari/iOS (`resume()` após gesto); UI, hook `useTuner` e exercício "afine a corda" (F3-04); constantes de afinação duplicadas em `chordNotes.ts` (diferença < 0,2 cent)

## VL-0034 — F3-02 Tons de referência e F3-04 Tela do afinador (aguardam teste do usuário)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefas:** F3-02, F3-04 (ambas seguem `[~]` até o usuário testar com violão; o exercício "afine a corda" não entrou)
- **Agentes:** audio-dsp (F3-02), frontend-ui (F3-04), agente principal (validação)
- **Escopo validado:** F3-02: `useReferenceTone()` -> `{ playingString, error, playString(n), stop() }` e camada pura `createReferenceTone(ctx, onEnded?)` em `apps/web/src/audio/tuner/`; tom contínuo de 8 s com 6 harmônicos, ataque de 30 ms e saída de 60 ms, uma corda por vez, frequências de `STANDARD_STRINGS`, nós desconectados no `onended` (20 trocas seguidas terminam com 0 nós), contexto único via `session.ts` (`acquireContextFromGesture()` novo). F3-04: `useTuner` (import dinâmico do módulo de pitch; `stop()` ao desmontar, ao ocultar a aba e ao desligar), `TunerScreen` (nota, corda, Hz, cents, veredito com ícone e texto, seletor de corda-alvo, aviso de privacidade, mensagem própria para os 6 `MicError`, região `aria-live` por mudança de categoria), `CentsMeter`, chaves `tuner.*` no catálogo pt-BR, tom de referência bloqueado enquanto o microfone está ligado
- **Comandos executados (agente principal):** `pnpm test` em `apps/web` 3 vezes seguidas: 34 arquivos e 334 testes passando nas 3 (descarta a falha intermitente de 7 testes que o audio-dsp viu uma vez, provavelmente porque rodou durante a edição da página pelo frontend-ui); `HTTP_PORT=8088 HTTPS_PORT=8443 pnpm validate --stack` → format, lint, typecheck, test (shared 111, content 41, api 71, web 334), content:validate, web build, docker dev e prod, stack up/healthy/endpoints: todos OK. Build (relato do agente): chunk `tuner-*.js` com 1,08 kB gzip e worklet de 2,3 kB à parte, carregados só ao abrir o afinador; bundle principal 136 kB gzip
- **Ocorrências:** o stack dev foi derrubado ao fim do `--stack`; `TunerPage` é importada de forma estática em `App.tsx` (o código pesado é lazy)
- **NÃO VERIFICADO:** tela em 360×640, 768×1024 e 1280×800 (a máquina não tem navegador; os agentes não viram a tela); contraste e foco visível; microfone real, permissão e `getUserMedia` sob HTTPS; worklet em navegador; tom de referência no alto-falante (altura correta, volume com ganho 0,28, ausência de clique, E2 e A2 audíveis em celular); teclado e leitor de tela (limiar de 800 ms do `aria-live` é estimativa); se o microfone capta o próprio tom (a UI bloqueia o tom com o microfone ligado, mas não foi testado de verdade); Safari/iOS (`resume()` após gesto); Lighthouse e E2E; `useReferenceTone` não respeita `feedbackPrefs` de propósito (toque é pedido explícito)

## VL-0035 — F1-22 Pendências da revisão de segurança da F1-08
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-22
- **Agentes:** backend-api (itens a, b, c, d, e, g), devops-infra (item imagem de produção), agente principal (validação)
- **Escopo validado:** (a) M2: relaxamento de pisos por `guestClaim` só para claim novo ou recente (`CLAIMED_AT` dentro de `GUEST_CLAIM_MAX_AGE_DAYS`), teto de 3 `guestId` por usuário (`GUEST_CLAIMS_MAX_PER_USER`, rejeição `GUEST_CLAIM_LIMIT`); (b) M3: cota de 500 eventos novos por usuário por dia UTC (`SYNC_DAILY_EVENT_QUOTA`, por `RECEIVED_AT`, rejeição por evento `DAILY_QUOTA_EXCEEDED`), `goalEvents` a partir do primeiro dia afetado, progresso de lição por chave primária mais `mergeLessonProgress` (função pura), com testes de permutação e de custo constante (3 e 60 dias); (c) ETag do currículo = SHA-256 do JSON canônico do currículo, `If-None-Match` com lista, `W/` e `*`; (d) `EVENT_ID_CONFLICT` nos dois casos de id de outra conta (`EVENT_OWNED_BY_OTHER` removido), distinção só em contagem no log; (e) ORA-00060 como 503 `DB_BUSY` com `Retry-After: 1`, `isUniqueViolation` compara o nome inteiro da constraint; (g) schemas de `exercise.answered`, `review.graded` e `practice.self_reported` (só log, sem XP/streak/meta; `AnyProgressEventSchema` no servidor, `ProgressEventSchema` do web inalterado); infra: imagem de produção copia `packages/content/units` para `/app/content/units` (root:root, leitura para `node`), `CONTENT_DIR` no compose base e no dev (`/repo/packages/content/units`); emenda F1-22 no ADR-0002; nota em `docs/validacao.md`
- **Comandos executados (agente principal):** `HTTP_PORT=8088 HTTPS_PORT=8443 pnpm validate --db --stack` → format, lint, typecheck, test (shared 133, content 41, api 99 + 50 pulados, web 371), content:validate, web build, docker dev e prod, stack up/healthy/endpoints, `db flyway info/validate`, `db app-privileges`, `db progress-model`, `db auth (integracao)` (15 de 15): todos OK. Integração completa da API no Oracle real: `docker compose ... run --rm --no-deps -e RUN_DB_TESTS=1 api pnpm exec vitest run` → 14 arquivos, 149 de 149 (inclui ORA-00060 real e ORA-00001 de outra constraint, `PK_GUEST_CLAIMS`); latência do sync de 100 eventos p50=171 ms, p95=238 ms, max=249 ms (limite p95 500 ms). Infra (devops-infra): `docker build --target prod` OK; imagem prod subiu `healthy` com projeto de teste isolado (`-p cifrai-prodtest`, sub-rede e portas próprias), `/api/health` e `/api/ready` 200 pelo proxy, projeto derrubado e imagens de teste removidas
- **Ocorrências:** a sub-rede fixa do compose (`172.31.250.0/24`) colide com um segundo projeto compose no mesmo host (o teste de prod usou um override fora do repo); `pnpm validate --stack` derrubou o stack dev ao final e o agente principal subiu de novo
- **NÃO VERIFICADO:** plano de execução das consultas novas no Oracle e índice `(USER_ID, RECEIVED_AT)` para a contagem da cota (migração nova a cargo do `oracle-db`, F1-23); corrida concorrente real de PK vinda do `batchErrors`; `Retry-After`, rate limit e `bodyLimit` por HTTP real (só `inject`); API com unidades de conteúdo reais (catálogo ainda vazio); `compose.dev.yaml` com o novo `CONTENT_DIR` foi exercitado pelo `validate --stack` (stack saudável), mas sem conteúdo; o cliente (F1-11) precisa tratar `DAILY_QUOTA_EXCEEDED` e `GUEST_CLAIM_LIMIT` como rejeição definitiva

## VL-0036 — Afinador: tom de corda dedilhada, contrabaixo e headstock (F3-02, F3-04; aguardam teste do usuário)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefas:** F3-02, F3-04 (seguem `[~]` até o usuário testar o novo layout)
- **Agentes:** audio-dsp (tom e baixo), frontend-ui (headstock), agente principal (validação e acesso por IP)
- **Escopo validado:** pedido do usuário após testar o VL-0034 ("afina muito bem", mas o tom contínuo "tá zoado"): (1) `useReferenceTone` agora dedilha UMA corda solta com a mesma voz e o mesmo engine dos acordes dos exercícios (`playChordFromGesture`), rededilha a cada 2,5 s, 5 vezes (~12,5 s), ou até `stop()`; oscilador contínuo removido; frequência de cada corda medida com `detectPitch` sobre o buffer sintetizado, erro < 5 cents nas 6 cordas; (2) contrabaixo no módulo: `INSTRUMENTS` (guitar, bass com E1 41,2034, A1 55, D2 73,4162, G2 97,9989 Hz), detector 33..600 Hz no baixo (66..1200 Hz na 12ª casa), integração ~2328 amostras no baixo, `TunerTracker` por instrumento e modo 12ª casa (alvo 2× a corda solta, vale também no violão), `playString(n, 'bass')`, saturação `tanh` (`lowEnd.ts`) para harmônicos do E1/A1; erro < 1 cent em senoides e Karplus-Strong do baixo, na 12ª casa e nas 6 cordas do violão; análise máxima de 4,4 ms e primeira leitura em 85 ms no baixo; (3) tela em formato de headstock em SVG original (violão 3+3, baixo 2+2), tarraxas que giram para apertar (corda baixa) ou afrouxar (alta) com seta e texto "Aperte"/"Afrouxe", parada com "Afinada!" dentro de ±5 cents, movimento reduzido sem rotação, seletor Violão/Contrabaixo, dica fixa da 12ª casa e toggle "Afinar na 12ª casa", modo demonstração só em DEV (`/afinador?demo`, fora do bundle de produção); (4) acesso pelo IP da LAN: `default_sni {$DEFAULT_SNI:localhost}` no Caddyfile e `DEFAULT_SNI` no compose (o navegador não envia SNI por IP)
- **Comandos executados (agente principal):** `pnpm test` em `apps/web` 3 vezes seguidas: 35 arquivos e 371 testes passando nas 3 (descarta as 2 falhas que o audio-dsp viu, causadas pela tela ainda em edição); `pnpm validate --db --stack`: todas as etapas OK (ver VL-0035). Com o proxy recriado com `SITE_ADDRESS="localhost, 192.168.20.234"` e `DEFAULT_SNI=192.168.20.234` (só no ambiente da execução, o `.env` do usuário não foi tocado): `https://192.168.20.234:8443/afinador`, `/api/ready` e `https://localhost:8443/...` respondem 200; antes, pelo IP, o handshake dava "TLS internal error"
- **Ocorrências:** o usuário digitou `https://192.168.20.234/:8443/afinador` (barra a mais antes da porta); um comando que misturava commit e push foi bloqueado pelo classificador (a autorização de push do usuário valia só para a rodada anterior): nada foi commitado nem enviado nesta fase; o certificado raiz do Caddy precisa ser instalado no navegador para o microfone funcionar por IP (contexto seguro)
- **NÃO VERIFICADO:** aparência do headstock em 360×640, 768×1024 e 1280×800 (sem navegador na máquina; pontos prováveis de ajuste: rótulos "Aperte"/"Afrouxe" perto do nome da corda de cima e do anel da tarraxa); sentido do giro das tarraxas contra um violão real (`spinFor` em `Headstock.tsx`); som do E1 e do A1 no alto-falante do celular (pode precisar ajustar o `drive`/harmônicos); detecção do baixo real com microfone de celular, `minRms` e clareza; latência e CPU do worklet com a janela maior em aparelho de entrada (F4-03); amostragem diferente de 44,1 e 48 kHz; Safari/iOS; contraste e foco visível; teclado e leitor de tela fora dos testes; no baixo o botão de tom toca a corda solta mesmo com a 12ª casa ligada (avisado na tela); exercício "afine a corda" segue de fora (F2-02)

## VL-0037 — F1-10 Revisão espaçada (SM-2 simplificado)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-10
- **Agentes:** backend-api (implementação), agente principal (validação)
- **Escopo validado:** `packages/shared/src/sm2.ts` (`applyGrade`, `replayCard` em ordem canônica, `extendCard`; facilidade inicial 2,5 e piso 1,3 com 2 casas, intervalos 1 e 6 dias e depois `round(intervalo*EF)` com teto de 365, nota < 3 zera as repetições e volta a 1 dia, `DUE_AT = effectiveTs + intervalo`); `review-cards.ts` (catálogo mínimo: cartão = acorde do `CHORD_CATALOG`, id `chord.<id>`, 10 cartões); projeção de `REVIEW_CARDS` no `POST /v1/sync` por replay localizado por `(userId, cardId)` na mesma transação do `FOR UPDATE` (caminho rápido sem ler o log quando as notas são estritamente posteriores ao `LAST_REVIEWED_AT`), eventos LATE contam no SM-2 e não mexem em XP, streak ou meta, `review.graded` com cartão fora do catálogo rejeitado com `UNKNOWN_CONTENT_REF`; `GET /v1/review/due?limit=` (padrão 20, máximo 50, por `DUE_AT`, dentro do escopo `/v1`, sessão e CSRF, rate limit das leituras); `reviewDueCount` no sync e no `GET /v1/progress`; emenda F1-10 no ADR-0002; sem migração nova
- **Comandos executados (agente principal):** `pnpm validate --db --stack` (com `SITE_ADDRESS="localhost, 192.168.20.234"` e `DEFAULT_SNI=192.168.20.234` no ambiente) → format, lint, typecheck, test (shared 146, content 41, api 107 + 55 de integração pulados, web 371), content:validate, web build, docker dev e prod, stack up/healthy/endpoints, `db flyway info/validate`, `db app-privileges`, `db progress-model`, `db auth (integracao)` (15 de 15): todos OK. Integração completa da API no Oracle real: `docker compose ... run --rm --no-deps -e RUN_DB_TESTS=1 api pnpm exec vitest run` → 14 arquivos, 162 de 162 (inclui a suíte HTTP contra o Oracle e o teste de `REVIEW_CARDS` após sync fora de ordem entre dois aparelhos); latência do sync de 100 eventos p50=182 ms, p95=228 ms (limite 500 ms). `EXPLAIN PLAN` do `dueCards` (relato do agente): usa `IX_REVIEW_CARDS_USER_DUE`, sem `TABLE ACCESS FULL`. Teste de custo (fake em memória): 0 linhas lidas no caminho rápido e 3 num replay de um cartão
- **Ocorrências:** nenhuma falha nesta rodada. Correção de um comentário meu anterior: o bump do `oracledb` é um PR do Dependabot em branch própria, não está na `main` (driver segue em 6.10.0)
- **NÃO VERIFICADO:** nenhum cliente emite `review.graded` ainda (fluxo ponta a ponta com o web fica para a F1-11, que deve usar ids `chord.*`); latência do sync com notas de revisão (o orçamento foi medido só com lições); dois aparelhos concorrentes no mesmo cartão (a serialização vem do `FOR UPDATE` já testado na F1-08); o piso de tempo por aparelho eleva notas antigas retroativas de um aparelho já sincronizado (comportamento previsto no ADR, não bug); decisão pedagógica em aberto para `pedagogy-content`: cartões de cifras de músicas, progressões e leitura de diagrama (unidade de revisão, quando o cartão é liberado ao aluno, se os ids ficam em `packages/content`)

## VL-0038 — F3-04 Reorganização do layout do afinador para celular (aguarda teste do usuário)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefas:** F3-04 (segue `[~]` até o usuário testar no celular)
- **Agentes:** frontend-ui (implementação), agente principal (validação)
- **Escopo validado:** pedido do usuário após testar no celular ("a barra de toque uma corda solta poderia ficar abaixo do headstock para conseguir acompanhar enquanto afina... reveja o layout pensando na experiência do usuário"): headstock no topo com altura por `--hs-max-h` (clamp sobre `100svh`), painel de leitura (nota, corda, Hz, cents, medidor fino, veredito, botão Ligar/Desligar microfone, erro com `role="alert"` e "Tentar de novo") abaixo dele, `sticky` encostado no menu inferior em < 48 rem (`z-index: 5`, menu com 20) e estático em tablet e desktop; configuração compacta (instrumento, corda alvo/Automático, 12ª casa sempre visível, dica do baixo recolhida atrás do botão "Dica" com `aria-expanded`); faixa do tom só quando o tom toca, há erro ou o usuário tocou no botão de tom com o microfone ligado; título e descrição `sr-only`; `viewBox` do headstock de 360×380 para 360×348; botões das tarraxas escalam com `cqw`, mínimo de 48 px; ordem do DOM e do Tab = instrumento, corda alvo, tarraxas, painel; `prefers-reduced-motion` e a região `aria-live` mantidos; novas chaves `tuner.bass.help` e `tuner.reading.label`
- **Comandos executados (agente principal):** `pnpm test` em `apps/web` 3 vezes seguidas: 35 arquivos e 376 testes passando nas 3; `pnpm validate --db --stack` (com `SITE_ADDRESS` e `DEFAULT_SNI` no ambiente) → format, lint, typecheck, test (shared 146, content 41, api 107 + 55 de integração pulados, web 376), content:validate, web build, docker dev e prod, stack up/healthy/endpoints, `db flyway info/validate`, `db app-privileges`, `db progress-model`, `db auth (integracao)` (15 de 15): todos OK. Stack dev de volta ao ar: `/api/ready` e `/afinador` 200 em `https://192.168.20.234:8443`. Nesta rodada a integração completa da API (162 de 162) não foi repetida porque nada em `apps/api` mudou desde o VL-0037
- **Ocorrências:** nenhuma falha. Os testes novos de layout (5) cobrem ordem do DOM, painel presente em repouso, ouvindo, com leitura e com erro, uma única região `aria-live` e dica do baixo recolhida/expansível; o caso de "ligando" é fraco (só confirma que o painel existe)
- **NÃO VERIFICADO:** aparência em qualquer tamanho (não há navegador na máquina; as alturas são contas de CSS): em 360×640 e 390×844, se o headstock (com o rótulo Aperte/Afrouxe) e o painel inteiro aparecem sem rolar e o painel encosta no menu sem cobrir tarraxas (constantes 26,25 rem e 29,75 rem em `styles.css` se precisar ajustar); influência da barra do navegador na altura útil; vão de alguns pixels em aparelho com notch (margem negativa da tela); mensagem de erro longa que faz o painel crescer; veredito em uma ou duas linhas sem o painel pular de altura; tablet 768×1024 e desktop 1280×800; contraste e foco visível; teclado e leitor de tela

## VL-0039 — F1-11 Motor offline-first: outbox em IndexedDB, sync e reconciliação (parcial, depende da F1-24)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-11 (segue `[~]`: motor validado só com API fake; o ponta a ponta com a API real exige as telas de conta, F1-24)
- **Agentes:** frontend-ui (implementação), agente principal (validação)
- **Escopo validado:** `apps/web/src/sync/` (`ProgressStorage` com IndexedDB nativo e fallback em memória; stores `meta`, `outbox_guest`, `outbox_account`, `acked`, `quarantine`; migração do banco `cifrai` v1 para v2 copiando os eventos antigos para `outbox_guest` e preservando `deviceId` e `lastSeq`; `clientSeq` atômico e único por aparelho, 25 appends concorrentes sem repetição; `SyncEngine` com lotes de até 100 eventos e 256 KB, `accepted`/`duplicate` confirmam, os 9 códigos de `SYNC_REJECT_CODES` vão para a quarentena com o motivo, backoff exponencial de 2 s a 5 min com jitter, `Retry-After` (limite de 15 min) respeitado em 429 e 503, 413 reduz o lote, 401 marca a sessão como expirada sem apagar o outbox, convidado nunca envia (só `claimGuest()` com `guestClaim`), um único voo (Web Locks quando existe, senão idempotência do servidor), gatilhos `online`, aba visível, debounce de 1,5 s e intervalo de 60 s só com a aba visível; `ApiClient` com schemas de `@cifrai/shared`; `storage.persist()` uma vez; reconciliação `progress/reconcile.ts` (visão = snapshot do servidor + outbox + confirmados ainda não cobertos, com `ackSeq`/`coversAckSeq`, sem XP duplicado mesmo se o GET falhar); pontos de extensão para a F1-24 em `sync/runtime.ts` (`signIn`, `claimGuest`, `discardGuestProgress`, `clearAccountData`, `startFreshGuest`, `setAuthTokenProvider`); `recordReviewGraded` com ids `chord.*`; `SyncIndicator` no Perfil com `useSyncStatus`; nenhuma dependência nova de runtime (`fake-indexeddb` já era devDependency)
- **Comandos executados (agente principal):** `pnpm test` em `apps/web` 3 vezes seguidas: 41 arquivos e 481 testes passando nas 3; primeira `pnpm validate --db --stack` FALHOU em `format:check` (10 arquivos do agente fora do padrão do Prettier); depois de `prettier --write` em `i18n/pt-BR.ts`, `progress/` e `sync/`, `pnpm validate --db --stack` (com `SITE_ADDRESS` e `DEFAULT_SNI` no ambiente) → todas as etapas OK: format, lint, typecheck, test (shared 146, content 41, api 107 + 55 de integração pulados, web 481), content:validate, web build, docker dev e prod, stack up/healthy/endpoints, `db flyway info/validate`, `db app-privileges`, `db progress-model`, `db auth (integracao)` (15 de 15). Stack dev de volta ao ar (`/api/ready`, `/perfil`, `/afinador` 200). Build do agente: chunk principal 146,17 kB gzip (orçamento 200 kB; não medido antes da mudança). A integração completa da API no Oracle (162 de 162) não foi repetida: nada em `apps/api` ou `packages/shared` mudou desde o VL-0037
- **Ocorrências:** (1) falha de `format:check` na primeira rodada, corrigida só com formatação (sem mudança de lógica); (2) `progress/eventStore.test.ts` removido pelo agente, com a cobertura migrada para `sync/storage.test.ts`; (3) o agente encontrou um 9º código de rejeição, `GUEST_ALREADY_CLAIMED`, que não constava do briefing
- **NÃO VERIFICADO:** IndexedDB real em Chrome, Firefox e Safari (só `fake-indexeddb`), em especial a migração v1→v2 com outra aba antiga aberta (`onblocked` faz o app cair para memória, dados antigos preservados); Web Locks e `BroadcastChannel` reais entre abas; `navigator.storage.persist()` e a limpeza de 7 dias do Safari/iOS; fluxo ponta a ponta com a API real (os testes usam API fake; a API só foi lida) e cookie `__Host-cifrai_sid` com `Origin` no navegador (depende da F1-24); latência e uso de CPU; o `SyncIndicator` não foi visto em tela; quarentena sem limite de tamanho e sem tela de consulta (`listQuarantine()` exposto); `exercise.answered` e `practice.self_reported` ainda sem ponto de emissão no web; `SyncResultSchema.code` é um enum fechado em `packages/shared` (um código novo da API faria o lote inteiro falhar no Zod e ficar parado como falha transitória, sem perder dados): decidir entre aceitar `z.string()` ou publicar a lista antes da API; a estimativa de XP de repetição no modo conta considera só os eventos pendentes; a sequência de streak do servidor maior que a janela de 30 dias assume que `current` termina em `lastDate`

## VL-0040 — F1-24 Telas de conta, claim e logout seguro (parcial, falta teste com API real no navegador)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-24 (segue `[~]`); F1-11 segue `[~]`
- **Agentes:** frontend-ui (implementação), agente principal (validação)
- **Escopo validado:** `apps/web/src/account/` (store, actions, authErrors, AuthPage `/entrar` e `/cadastro`, ClaimPrompt, AccountCard, TextField), `sync/apiClient.ts` (register/login/logout/me com `credentials: 'include'`), rotas, i18n, estilos. Restauração de sessão via `GET /v1/auth/me` (rede/5xx não desloga; 401 com conta local marca expirada sem perder outbox); logout só após sync e `POST /v1/auth/logout`, depois limpeza local e novo guestId/deviceId; erros anti-enumeração; displayName só como texto.
- **Comandos executados:** `pnpm validate --db --stack` → exit 0, todas as etapas OK (format, lint, typecheck, test, content:validate, web build, docker dev/prod, stack up/healthy/endpoints, flyway, app-privileges, progress-model, auth integração 15/15). Agente: `pnpm --filter web test` 44 arquivos, 507 testes. Stack reerguido: `/api/ready`, `/entrar`, `/cadastro`, `/perfil` → 200.
- **NÃO VERIFICADO:** fluxo manual no navegador contra a API real (cadastro → claim → recarregar → modo avião → logout), E2E mobile 360×640, IndexedDB real. Logout offline é bloqueado por decisão de segurança (cookie HttpOnly); lembretes de criar conta do ADR-0002 não implementados; "1 registros" no singular (texto só no plural).

## VL-0041 — Migração Oracle→PostgreSQL, etapas 0 a 2 (ADR-0005, serviço Postgres, migrações V001–V010)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** MIG-PG (etapas 0, 1 e 2 de 8; segue `[~]`); branch `feat/postgres`, tag `oracle-final` em 5fb4967
- **Agentes:** gemini-architect (segunda opinião sobre o ADR, via Gemini MCP: aprovou com ajustes, todos incorporados), devops-infra (etapa 1), oracle-db (etapa 2), agente principal (validação independente)
- **Escopo:** ADR-0005; serviço `postgres:17.12-alpine` (volume `pg_data`, healthcheck, init de papéis `cifrai_admin`/`cifrai_mig`/`cifrai_app`); migrações PostgreSQL novas V001–V010 em `db/migrations` (Oracle antigas em `db/legacy-oracle/migrations`); `db/tests/app-privileges.mjs` e `progress-model.mjs` reescritos com `pg` 8.23.1; colunas `birth_date`, `google_sub`; índice `(user_id, received_at)` (F1-23) em V004; Caddy com `trusted_proxies` do túnel Cloudflare.
- **Comandos executados (agente principal, Postgres isolado `-p cifrai-pgval`, porta 55434, senhas aleatórias, volume efêmero):** Flyway 13.12.2 `info` (10 Pending, schema vazio), `migrate` ("Successfully applied 10 migrations ... v010"), `validate` (10 validadas), `migrate` de novo ("up to date"); sem aviso de versão do PG 17.12. `node db/tests/app-privileges.mjs` exit 0 (28 OK, 0 falhas); `node db/tests/progress-model.mjs` exit 0 (74 OK, 0 falhas); `down -v` e 0 containers restantes. `pnpm format:check`, `pnpm lint`, `pnpm typecheck` OK. Etapa 1 (agente): healthy, papéis sem superusuário/CREATEDB/CREATEROLE, app sem DDL e sem CONNECT em `postgres`/`template1` (falha achada e corrigida na 1ª rodada). Volume do stack dev recriado com as senhas do `.env`: logins de `cifrai_app` e `cifrai_mig` OK, senha antiga/errada rejeitada pela rede.
- **Ocorrências:** (1) `cifrai_app` conectava em `postgres`/`template1` (CONNECT público), corrigido com REVOKE no init; (2) default privileges davam UPDATE/DELETE em `progress_events` e acesso ao histórico do Flyway ao app, corrigido com REVOKE nas migrações V004 e V001; (3) teste de senha antiga dentro do container passou por causa de `trust` em 127.0.0.1 (padrão da imagem), repetido pela rede interna e rejeitado.
- **NÃO VERIFICADO:** API contra PostgreSQL (etapa 3), integração e concorrência (etapa 4), `validate.sh --db` e CI com Postgres (etapa 5), revisão de segurança (etapa 6), migração incremental sobre versão intermediária (só "do zero" e reaplicar), restore de backup, `pnpm validate --stack` com o compose novo (o serviço `migrate` e o `validate.sh` ainda apontam para Oracle).

## VL-0042 — Migração Oracle→PostgreSQL, etapa 3 (API com `pg`)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** MIG-PG (etapa 3 de 8; segue `[~]`); branch `feat/postgres`, merge `--ff-only` local de 5 commits (7809a2c..6f0f85f), sem push
- **Agentes:** backend-api (implementação em worktree isolado), agente principal (validação independente)
- **Escopo:** `apps/api/src/db/postgres.ts` (pool `pg`, `pool.on('error')`, parsers bigint/date/numeric por pool, timeouts), `db/errors.ts` (SQLSTATE: 23505 por constraint, 40P01/40001/55P03/57014 → 503 `DB_BUSY`, conexão → `DB_UNAVAILABLE`), repositórios reescritos (`ON CONFLICT` com alvo explícito, lote por `unnest ... WITH ORDINALITY`, chaves ordenadas e deduplicadas, uuid/boolean/bytea nativos, payload `text` canônico), `nul-guard.ts` (U+0000 → 400 em body/query), config `PG_*`/`DATABASE_URL`, `UserRecord` com `googleSub`/`birthDate` e `passwordHash` nulável, remoção de `oracledb`, serviço `api` do compose lendo `PG_*`.
- **Comandos executados (agente principal, Postgres 17.12 isolado `-p cifrai-pgval`, porta 55434, senhas aleatórias, volume efêmero):** Flyway `migrate` ("Successfully applied 10 migrations ... v010"); `RUN_DB_TESTS=1 pnpm --filter @cifrai/api exec vitest run` 3 vezes seguidas: 15 arquivos, 192 testes passando nas 3 (agente: 6 de 6, p95 do sync de 100 eventos = 100 ms); `pnpm lint`, `pnpm typecheck`, `prettier --check .` OK; `grep -i oracle apps/api/src` sem ocorrência; diff sem segredo; `down -v` sem restos. Agente: smoke do build (`/health` 200, `/ready` ready), `db-check.mjs` como `cifrai_app` (DDL negado).
- **Cobertura nova:** mesmo `eventId` de dois usuários concorrente (8 rodadas: 1 accepted + 1 `EVENT_ID_CONFLICT`, 1 linha), lotes cruzados sem deadlock, NUL → 400 sem gravar, reenvio ×3 idempotente (linhas e XP), 40P01 real → 503, 55P03 real, `cifrai_app` sem UPDATE/DELETE em `progress_events`, 4 registros simultâneos do mesmo e-mail (1×201, 3×409), conta só-Google não autentica por senha, plano de `dueCards` usa `ix_review_cards_user_due`.
- **Ocorrências:** (1) 1ª rodada minha falhou por falta de `SESSION_SECRET` no ambiente do teste (erro meu, não do código); (2) commits intermediários do agente não compilam isolados, só o estado final.
- **NÃO VERIFICADO:** Node 24 (máquina em Node 20.20.2; CI usa 24), cenários multi-processo e carga (etapa 4), `validate.sh --db` e CI com Postgres, serviço `migrate` e `.env.example` ainda com `ORACLE_*` (etapa 5), stack dev ainda com API antiga no ar, `depends_on: postgres` do `api`, revisão de segurança da guarda de NUL, `passwordHash` nulável e `DATABASE_URL` (etapa 6).

## VL-0043 — Migração Oracle→PostgreSQL, etapa 5a (stack dev, `migrate`, `validate --db`, CI)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** MIG-PG (etapa 5a; segue `[~]`); commits locais ce983d2, 3043b8c, 32f188e em `feat/postgres`, sem push
- **Agentes:** devops-infra (implementação), agente principal (validação independente)
- **Escopo:** `migrate` = Flyway 13.12.2 contra `jdbc:postgresql://postgres:5432/cifrai` com `cifrai_mig`; `api` com `depends_on` postgres healthy; `ORACLE_*` removido de `compose.yaml` e `.env.example`; `validate --db` sobe Postgres efêmero isolado (`infra/compose.dbtest.yaml`, projeto `cifrai-dbtest`, sem porta publicada, senhas e `SESSION_SECRET` aleatórios, `down -v` no trap); job `db` no CI (`pnpm validate --db`, Node 24 via `.nvmrc`, `.env` dummy) e `images` com `needs: [validate, db]`.
- **Causa do 502 (hot reload):** volume anônimo de `node_modules` da API dev sem o `pg`; corrigido com `up -d --build -V`.
- **Comandos executados (agente):** `SITE_ADDRESS=localhost DEFAULT_SNI=localhost pnpm validate --db --stack` → todas as etapas OK (format, lint, typecheck, test, content:validate, web build, docker dev/prod, stack up/healthy/endpoints, flyway migrate/validate, app-privileges, progress-model, integração da API 64 testes); Flyway no banco dev: "Successfully applied 10 migrations ... v010".
- **Comandos executados (agente principal):** `docker ps`: api, postgres, proxy e web `healthy`, arasuper-app e proxy-nginx intactos; `/api/ready` 200 em `https://localhost:8443` e em `https://cifrai.feliperalab.com`; `/` e `/entrar` 200; via domínio público: register 201, register duplicado 409, login 200, senha errada 401, displayName com `\u0000` 400; usuário de teste removido (`DELETE 1`); `grep -i oracle` em compose, `.env.example`, `infra/scripts`, `.github` sem ocorrência; diff sem segredo.
- **Ocorrências:** `compose up` sem `HTTP_PORT=8088 HTTPS_PORT=8443` falha na porta 80 (ocupada pelo proxy-nginx); `validate --stack` derruba o stack dev por desenho (reerguido à mão).
- **NÃO VERIFICADO:** workflow do CI no GitHub (sem push; YAML só lido, sem actionlint) e Node 24 nas integrações até o primeiro push; `compose.prod.yaml` com Postgres e `migrate` sobre volume existente; backup `pg_dump`, restore e runbooks (etapa 5b); cenários multi-processo e carga (etapa 4); `validate --db` repete lint/testes do job `validate` (custo de minutos).

## VL-0044 — Migração Oracle→PostgreSQL, etapa 5b (backup, restore e runbooks)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** MIG-PG (etapa 5b; segue `[~]`); commits locais a8c5dbe, 1ffb83b, 00168a7, 5fc6fde em `feat/postgres`, sem push
- **Agentes:** devops-infra (implementação), agente principal (validação independente)
- **Escopo:** `infra/scripts/backup.sh` (`pg_dump -Fc` como `cifrai_mig` por socket Unix, sem senha em argv, `pg_restore --list`, `.sha256`, permissões 700/600, `age` opcional com `BACKUP_REQUIRE_ENCRYPTION=1`, retenção `BACKUP_KEEP_DAYS`, hook `BACKUP_UPLOAD_CMD`), `restore.sh` (padrão: container efêmero sem rede; `--target-db`; `cifrai` só com `--force-overwrite` e confirmação; banco parcial removido em falha), `test-backup-restore.sh` e `infra/compose.bkptest.yaml` (projeto `cifrai-bkptest`, sem portas), runbooks `docs/runbooks/{backup-restore,upgrade-major-postgres,troca-senha-papeis}.md`, `.gitignore` (`backups/`, `*.dump.age`, `*.dump.sha256`).
- **Comandos executados (agente principal):** `bash -n` nos 3 scripts OK; `bash infra/scripts/test-backup-restore.sh` → rc=0, "RESULTADO: todas as verificacoes passaram" (agente: 26 checagens PASS; contagens e MD5 por tabela idênticos após restore em banco novo e sobre `cifrai` com `--force-overwrite`; `flyway validate` das 10 migrações no restaurado; caminho `.age`; recusas sem `--force-overwrite`, com confirmação errada, com identidade `.age` inválida; retenção e hook). A linha `FAIL CONNECT so no banco cifrai` do `app-privileges.mjs` em `cifrai_restored` é esperada (restore concede CONNECT ao banco novo; o teste exige que seja a única). Depois: sem container nem volume `bkptest`; stack dev `healthy`; arasuper-app e proxy-nginx intactos; diff sem segredo (senhas do `restore.sh` são aleatórias do container descartável).
- **Ocorrências:** bug achado pela prova e corrigido (restore `.age` com identidade errada deixava banco vazio); conexões locais no container são `trust` (pg_hba da imagem), então o teste de senha tem de ir pela rede (no runbook).
- **NÃO VERIFICADO:** `age` do host (usado shim com `age` 1.2.1 em container); `BACKUP_UPLOAD_CMD` com destino remoto real e agendamento (cron); upgrade de major (nenhum dos dois métodos executado); troca de senha de `cifrai_mig`/`cifrai_admin` e `pg_terminate_backend`; dump grande ou do banco dev/prod; `shellcheck` (ausente); a prova não está no `pnpm validate` nem no CI. Lacunas: `compose.prod.yaml` e `deploy.sh` não existem (nada chama o `backup.sh` antes do `migrate` em prod); `docs/validacao.md` e a nota do `db/README.md` ainda citam Oracle (etapa 7).

## VL-0045 — Migração Oracle→PostgreSQL, etapa 6 (revisão de segurança G10) e correções
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** MIG-PG (etapa 6; segue `[~]`); commits locais 46da15f, 862702d, 8cc90d0, c7ddab1, 9b3cce6, e0b6143, 26bd46b em `feat/postgres`, sem push
- **Agentes:** security-reviewer (revisão só leitura, com provas em Postgres efêmero), devops-infra e backend-api (correções), agente principal (confirmação do A1 e validação independente)
- **Resultado da revisão:** liberar com ressalvas. Sem SQL injection nem IDOR; `cifrai_app` limitado a DML (TEMP, `COPY PROGRAM`, `pg_read_file`, `CREATE EXTENSION`, `SET ROLE`, UPDATE/DELETE em `progress_events` e no histórico do Flyway negados); sem spoof direto de `Cf-Connecting-Ip` pela 8443; `DELETE FROM users` apaga eventos em cascata (exclusão LGPD).
- **Achados e correções:** A1 (alta) todos os usuários do túnel compartilhavam o IP do rate limit (Caddy não repassava o IP real): `client_ip_headers Cf-Connecting-Ip` e `header_up X-Forwarded-For {client_ip}`, provado em Caddy efêmero (peer confiável usa o `Cf-Connecting-Ip`; XFF forjado e peer não confiável ignorados) e no stack dev (cabeçalhos forjados ignorados). M1 backup agora exige criptografia por padrão. M2 `cifrai_app` criava large objects e derrubava o `pg_dump`: REVOKE dos `lo_*` de PUBLIC em `infra/postgres/init/lib/lo-hardening.sql` (init e `harden-postgres.sh` para volumes existentes; migração V011 descartada porque as funções pertencem a `cifrai_admin`), `pg_dump --no-large-objects --exclude-schema=pg_catalog`, checagens novas em `app-privileges.mjs`. B1 senhas fora do argv (`\getenv`; provado sem a senha em cmdline). B2 init recusa `CHANGE_ME*`/`dev_*` com `INIT_ENV=production`; defaults removidos do `compose.dev.yaml`. B3 chave privada do `age` fora da VM (runbook). B4 `backups/` no `.dockerignore`. Serializer de `err` sem `detail`/`where`/`hint` do pg, com 5 testes. `compose.dbtest.yaml` ganhou sub-rede própria (172.31.249.0/24) para não colidir com o stack dev.
- **Comandos executados (agente principal):** `SITE_ADDRESS=localhost DEFAULT_SNI=localhost pnpm validate --db` → rc=0, todas as etapas OK (format, lint, typecheck, test, content:validate, web build, docker dev/prod, postgres efêmero, flyway, app-privileges, progress-model, integração da API); `bash infra/scripts/test-backup-restore.sh` → rc=0, "todas as verificacoes passaram" (a linha `FAIL CONNECT so no banco cifrai` é a esperada do restore em banco novo); sem container nem volume `dbtest`/`bkptest` restantes; `git status` limpo; stack dev `healthy`; `/api/ready` público 200; Caddyfile conferido (linhas 13 e 25). `content:validate` com 0 unidades é o comportamento previsto (conteúdo real é da F2).
- **Ocorrências:** teste do agente criou um large object no banco dev (OID 16569), removido com `lo_unlink` (contagem 0). Se o stack dev for recriado, o `postgres` é recriado por causa de `INIT_ENV` (volume preservado).
- **NÃO VERIFICADO:** túnel Cloudflare real e o nginx/`cloudflared` da VM 192.168.20.203 (não revisados: se ela repassar um `Cf-Connecting-Ip` enviado pelo cliente, o valor volta a ser forjável); caminho criptografado do backup (sem `age` no PATH; só provado antes com shim em container); `harden-postgres.sh` em prod; `pnpm validate --stack`; CI no GitHub; erro do pg com `message` contendo valor (só truncado a 200, não saneado); `pnpm audit` e `pg` 8.23.1; Cloudflare Access/WAF. **Decisões pendentes (produto/LGPD):** `birth_date` existe mas nada coleta (idade mínima e art. 14); `cap_drop`/`no-new-privileges`/`stop_grace_period` do postgres (F5-06); timeouts do `cifrai_app` desligáveis por sessão (aceito e documentado).

## VL-0046 — Migração Oracle→PostgreSQL, etapa 7 (documentação e agentes)
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** MIG-PG (etapa 7; segue `[~]`); commits locais 6a3fdee, daa8a70, 647fdcf em `feat/postgres`, sem push
- **Agentes:** general-purpose (redação, só texto), agente principal (validação)
- **Escopo:** `CLAUDE.md` (seções 2, 4, 6 reescrita como "PostgreSQL 17: regras", 9 e 11), agente `oracle-db` → `postgres-db` (`git mv`, reescrito) e menções nos outros seis agentes, `AGENTS.md`, `README.md`, `docs/validacao.md` (o que `--db` faz, prova de backup/restore, job `db` do CI), `db/README.md`, notas "parcialmente substituído pelo ADR-0005" nos ADR-0001, 0002 e 0004, ADR-0005 com status "aceito (implementado em `feat/postgres`; aguarda merge)", seção "Implementação" e **"aceite do usuário: pendente"**.
- **Comandos executados (agente principal):** `git diff e60649c..HEAD --name-only` só com `.md` (sem código, SQL, scripts, compose ou CI alterados); leitura da seção 6 do `CLAUDE.md` contra o implementado (papéis, `$n`, tipos, payload `text`, constraints nomeadas, `ON CONFLICT` com alvo, parsers, SQLSTATE, backup, init só em volume vazio, `INIT_ENV`); `docker compose -f compose.yaml -f compose.dev.yaml --profile migrate run --rm migrate info` (comando do `db/README.md`) → 10 migrações `Success`; após isso o `postgres` foi recriado pela variável `INIT_ENV` nova (esperado), voltou `healthy`, `flyway_schema_history` com 10 linhas, `/api/ready` público 200, api, proxy e web `healthy`. `task_state.md` atualizado (ambiente, F5-02 → `postgres-db`).
- **Ocorrências:** `prettier` ignora `*.md` e `.claude` (`.prettierignore`), então a formatação dos textos não foi checada por ele; o agente corrigiu no runbook uma remissão a "V011" (migração descartada).
- **NÃO VERIFICADO:** o texto da seção "Implementação" do ADR-0005 sobre o VL-0045 foi escrito a partir do título do commit e do cabeçalho (conferi o VL-0045 que registrei, mas não reli palavra por palavra); os demais comandos citados em `docs/validacao.md` e nos runbooks só foram executados nas etapas 5a e 5b. **Esquecimentos conhecidos (etapa 8):** `db/tests/app-privileges.mjs:82` (rótulo "Oracle: NULL"), comentários "modelo Oracle" em `db/migrations/V001` e `V004` (migrações: não editar; a V001 e a V004 não mudaram de conteúdo desde a aplicação), `packages/shared/src/auth.ts:50` e `auth.test.ts:20` (comentário dizendo que `''` é NULL no Oracle, agora falso), `db/legacy-oracle/**` e `db/admin/**` (remover), memórias do usuário que citem Oracle.

## VL-0047 — Migração Oracle→PostgreSQL, etapa 8 (limpeza do Oracle) e CI da branch
- **Data:** 2026-12-05 (fuso de referência: America/Rio_Branco)
- **Tarefa:** MIG-PG (etapas 0 a 8 implementadas; segue `[~]` até o merge na `main` e o desligamento do Oracle); commit local 596dd7b, mais o push de `feat/postgres` (aceite do ADR-0005 registrado pelo usuário em 2026-12-05)
- **Agentes:** postgres-db (implementação), agente principal (validação independente)
- **Escopo:** `git rm -r db/legacy-oracle db/admin` (histórico na tag `oracle-final`, 5fb4967); `wallet` removido de `.dockerignore`/`.gitignore`; README e `db/README.md` com a nota de histórico; nota `oracle-final` nos ADR-0001, 0002 e 0004; comentários e rótulos falsos corrigidos (`packages/shared/src/auth.ts` e `auth.test.ts`, `db/tests/app-privileges.mjs`, erro simulado `ORA-12514` em `apps/api/src/app.test.ts`), sem mudar comportamento. Não havia resquício de `oracledb`, `ORACLE_*`, `instantclient` ou `host.docker.internal` em dependências, Dockerfiles, CI, compose e scripts. Migrações V001 a V010 intactas.
- **CI da branch:** `gh workflow run ci.yml --ref feat/postgres` (o CI só dispara em push na `main` e em PR; o push da branch não rodou nada) → run 47594685340, `completed success`: `validate`, `db (Postgres 17 + Flyway + integracao da API)`, `images (web)` e `images (api)` verdes, em Node 24 (`.nvmrc`). Esse run foi sobre o estado até o ADR aceito, antes do commit 596dd7b.
- **Comandos executados (agente):** `pnpm install --frozen-lockfile` (lockfile atualizado), `pnpm lint`, `pnpm typecheck`, `prettier --check .`, `pnpm test` (api 133 + 64 pulados, web 509) e `SITE_ADDRESS=localhost DEFAULT_SNI=localhost pnpm validate --db` → "RESULTADO: OK, todas as etapas passaram" (integração da API 64 testes).
- **Comandos executados (agente principal):** `git show --stat` do 596dd7b (remoções de `db/legacy-oracle` e `db/admin` mais os poucos arquivos acima); grep por oracle|oracledb|ORA-|thin mode|instantclient|wallet|host.docker.internal fora de VL/task_state/lockfile/ADRs antigos: só restam README (nota da tag), `db/README.md`, comentários de V001 e V004 (migrações, intocáveis) e o histórico legítimo; `pnpm lint` e `typecheck` (4 pacotes cada), `prettier --check .` OK, `@cifrai/api test` 133 passam e 64 pulados, `@cifrai/shared test` 146 passam; worktree da etapa 3 e sua branch removidos. Memórias do projeto (ci-github-actions, timezone-rio-branco) atualizadas para Postgres.
- **NÃO VERIFICADO:** CI sobre o commit 596dd7b (não enviado ao GitHub ainda); `pnpm validate --stack` completo no estado final; merge na `main` (as imagens do GHCR só publicam em push na `main`); **Oracle 19c ainda ligado**: desligar (VM/serviço) é ação do usuário, por último; backup antigo do Oracle, se houver, não foi tratado; etapa 4 (multi-processo e carga) não executada como etapa própria (concorrência já coberta em VL-0042 e VL-0043).

## VL-0048 — Produção: `compose.prod.yaml`, `deploy.sh`/`rollback.sh` e backup agendado (systemd)
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** pendências de produção da MIG-PG (F5-02 em parte); commits 8f2867b, 6b11a95 e merge local 49ef21f na `main`, sem push
- **Agentes:** devops-infra (implementação em worktree), agente principal (validação independente)
- **Escopo:** `compose.prod.yaml` (imagens `ghcr.io/feliperaac/cifrai-{api,web}:${IMAGE_TAG:?}` sem `build`, `cap_drop: ALL` com `cap_add` mínimo, `read_only`, `no-new-privileges`, `init`, `stop_grace_period`, limites de memória/CPU/pids, `restart: unless-stopped`, `INIT_ENV=production`, Postgres sem porta publicada); `TLS_MODE` no Caddy (padrão `internal`, atrás do túnel Cloudflare; e-mail = certificado automático); `infra/scripts/deploy.sh` (valida → pull → postgres up → `backup.sh` ANTES do `migrate`, abortando se falhar → `harden-postgres.sh` → migrate → `up -d --wait` → smoke → registra tag anterior; exige checkout = commit da tag; `flock`; `.env` 600; `--dry-run`), `rollback.sh` (só imagens; migração não é revertida), `lib/deploy-lib.sh`, `test-deploy.sh`; systemd `cifrai-backup.service`/`.timer` (08:15 UTC = 03:15 Rio Branco, `Persistent=true`, hardening, `OnFailure=cifrai-backup-failed.service`) e `backup.env.example` sem segredos; runbooks `deploy.md` e `backup-agendado.md`.
- **Comandos executados (agente principal):** `bash infra/scripts/test-deploy.sh` (projeto `cifrai-deploytest`, sub-rede 172.31.248.0/24, 127.0.0.1:18080/18443) → rc=0, "RESULTADO: todas as checagens passaram", **sem `age` no PATH** (variante `BACKUP_REQUIRE_ENCRYPTION=0`, que o agente não tinha executado): deploy A, deploy B com backup falho abortado antes do migrate, deploy B com backup e upload simulado, rollback para A, hardening dos 4 containers; `down -v` ao fim, sem container nem volume `deploytest` restantes; stack dev `healthy` e `/api/ready` público 200 antes e depois do merge; diff lido (compose.prod, deploy.sh, units systemd). Agente: `pnpm validate --db`, `prettier --check .`, `pnpm lint` OK, `systemd-analyze verify` sem erros, `caddy adapt` com `internal` e com e-mail (issuer acme/zerossl).
- **Ocorrências:** `cap_drop: ALL` quebrou o Caddy (file capability): `NET_BIND_SERVICE` no `web` e no `proxy`; o Postgres precisa de CHOWN, DAC_OVERRIDE, FOWNER, SETUID e SETGID; o `validate --db` do worktree pulou a etapa de banco por falta de `.env` (reexecutado com cópia do `.env.example`).
- **NÃO VERIFICADO:** VM de produção; certificado ACME real; execução real pelo systemd e pelo timer (`ReadWritePaths`/`ProtectHome` podem pedir ajuste no primeiro `systemctl start`, `OnFailure=` real, usuário `cifrai` no grupo `docker`); `age` real do apt (a prova usa shim em container) e a variante criptografada na minha execução; upload remoto real (rclone, rsync, S3: só `cp` simulado) e o destino é escolha do usuário; `pull` do GHCR (`DEPLOY_SKIP_PULL=1`); deploy `dev`; bloqueio de checkout diferente da tag; restore de dump de produção; migração incompatível com rollback; `test-deploy.sh` fora do `pnpm validate` e do CI.

## VL-0049 — Login com Google e cadastro básico (ADR-0006): backend, front, CSP, botão e revisão de segurança
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** ADR-0006 (login Google + cadastro com data de nascimento e regra de idade); commits c3a5503 (ADR), 0fec19d (backend), 0fe2c86, 39729ed, e819db7, a23899b e o commit do ajuste do botão, na `main`
- **Agentes:** backend-api, frontend-ui, devops-infra (implementação), security-reviewer (revisão), agente principal (validação independente)
- **Escopo:** V011 (`users.guardian_consent_at`), `packages/shared/src/auth.ts` (idade, schemas, códigos de erro), API (`jose`, `/v1/auth/providers`, `/google`, `/google/complete`, `signupToken` HMAC de 10 min sem gravar nada, 409 `EMAIL_TAKEN` sem vínculo automático, `register` exige `birthDate`), front (AuthPage, AgeFields, GoogleButton, GoogleCompletePage), CSP do front liberando só o GIS (`style-src-elem` com `unsafe-inline` para o `<style>` do GIS), `theme-init.js` fora do HTML.
- **Evidências:** backend: 297 testes de integração ×3 e 37 checagens de privilégio; registro real: adulto 201, sem data 400, 11 anos 403 sem linha criada, 14 anos sem consentimento 422, 14 com 201. CSP verificada em Chrome real (formulário, fontes, navegação, botão do Google). Botão (pill, largura do formulário até 400 px, altura fixa 2,5 rem, esqueleto reservado, fade-in, cache do `/providers` na sessão do SPA, redesenho por ResizeObserver): `vitest run src/account` 79 passam (7 arquivos), `pnpm lint`, `pnpm typecheck`, `prettier --check .` OK, `pnpm --filter web test` 48 arquivos / 562 testes, build com chunk principal 151,13 kB gzip (limite 200).
- **Ocorrências:** CSP bloqueava o `<style>` inline do GIS (corrigido); cache do `/providers` vazou entre testes (10 falhas; `resetGoogleProvidersCache()` num `beforeEach`); botão ficava mais estreito que o formulário e o wrapper com borda parecia "botão sobre botão" (decoração removida); salto no carregamento (espaço reservado + fade-in).
- **Revisão de segurança (achados para decidir):** rota de exclusão de conta `DELETE /v1/account` (LGPD art. 18, F5-06); minimização/retenção e texto de ajuda de `birth_date`; versão/hash do texto de consentimento do responsável; revogar sessão anterior em `complete`/`register`; `maxTokenAge: '10m'` (e nonce opcional) no `jwtVerify`; burlar o limite de idade reusando o mesmo `signupToken` após 403; texto neutro para `EMAIL_TAKEN`; `UPDATE` por coluna para `cifrai_app`; filtrar caracteres bidi em nomes; HKDF do `SESSION_SECRET` na rotação; GIS na WebView do APK (F4); checar ECA Digital (Lei 15.211/2025) com jurídico; política de privacidade (F5-06).
- **NÃO VERIFICADO:** login real com a conta Google (o e-mail do usuário precisa estar como usuário de teste em Audience, origem https://cifrai.feliperalab.com autorizada); botão em celular real depois dos ajustes; service worker, AudioWorklet e afinador sob a nova CSP na imagem de produção via HTTPS; `pnpm validate --stack` no estado final; GIS dentro do APK.

## VL-0050 — F1-23 (plano da cota diária no PostgreSQL) e login Google real
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-23 (fechada); confirmação manual do ADR-0006 (login Google)
- **Agentes:** agente principal
- **Login Google (relato do usuário, teste manual no staging):** o login funcionou; nome e e-mail foram aproveitados, o app pediu a data de nascimento e o cadastro concluiu. Fecha o item "login real com a conta Google" do NÃO VERIFICADO do VL-0049.
- **F1-23:** `ix_progress_events_user_received (user_id, received_at)` existe em `V004` e foi aplicado no banco dev (Flyway, 11 migrações). Consulta da cota (`progress-repository.ts:214`: `count(*) ... WHERE user_id = $1 AND received_at >= $2`) conferida com `EXPLAIN` dentro de transação com `ROLLBACK`, no container `cifrai-postgres-1` (banco `cifrai`, schema `cifrai`, `enable_seqscan=off`): `Aggregate → Index Scan using ix_progress_events_user_date` com `Index Cond: user_id = ...` e `Filter` em `received_at`; com `user_id = gen_random_uuid()` (volátil) usou `ix_progress_events_user_received` num Bitmap Index Scan.
- **NÃO VERIFICADO:** o plano com volume real. A tabela dev tem poucas linhas, então o planejador escolheu por custo e `enable_seqscan=off` foi forçado; o `ix_progress_events_user_received` só foi escolhido no caso com `gen_random_uuid()`. Falta rodar com carga (etapa 4 da MIG-PG, opcional). Todos os índices de `progress_events` começam por `user_id`, então a consulta nunca varre a tabela inteira por usuário.

## VL-0051 — Teste manual da F1-24: erro da data de nascimento e sync rejeitado (UNKNOWN_CONTENT_REF)
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-24 / F1-11 (seguem `[~]` até o reteste do usuário)
- **Agentes:** agente principal
- **Achados do usuário (staging, conta `teste+1@exemplo.com`):** (1) o erro "Informe sua data de nascimento" persistia depois de digitar a data e escondia o aviso de menor; (2) lição 1 concluída mostrou +10 XP, mas a meta diária da trilha ficou em 0 e a lição 2 não abriu.
- **Causa 1:** `fieldErrors` só era recalculado no envio; com menor de idade o botão fica desabilitado, então o erro velho nunca saía, e em `AgeFields` o erro gravado tinha prioridade sobre o aviso da faixa. **Correção:** `withoutAgeErrors` limpa os erros de data/responsável ao alterar o campo (`AuthPage`, `GoogleCompletePage`); teste novo em `RegisterAge.test.tsx`.
- **Causa 2 (log da API):** `POST /v1/sync` → `received:1, accepted:0, rejected:1, codes:{UNKNOWN_CONTENT_REF:1}`. A trilha de dev usa `fixtureCatalog.ts` (u99, u98, u97), mas o servidor carrega `packages/content/units`, vazio; a rejeição é definitiva, o resumo é refeito a partir do servidor e o XP estimado some. Não é defeito das telas de conta.
- **Correção da causa 2:** `packages/content/dev-units/{u97,u98,u99}.json` (curso `c99`, gerado a partir das fixtures: 3 unidades, 10 lições, 110 exercícios, XP total 235), `CONTENT_DIR` do `compose.dev.yaml` aponta para ele (a imagem de produção continua copiando só `units/`); teste `fixtureCatalog.test.ts` garante que o espelho não diverge (unidades, lições, XP, status). Quando a F2 trouxer conteúdo real em `units/`, remover o override.
- **Comandos executados:** `validateUnitsDir(dev-units)` → ok, 3 unidades, 10 lições (9 ativas, 1 aposentada), 110 exercícios; `docker compose -f compose.yaml -f compose.dev.yaml up -d --no-deps api` → api `healthy`, log "content loaded"; `npx tsc --noEmit` (web) sem erros; `eslint` (account, pages/dev) sem problemas; `prettier --check .` OK; `vitest run` (web) 49 arquivos / 564 testes passam.
- **NÃO VERIFICADO:** reteste no navegador com a API real (a lição 1 refeita deve virar `accepted:1`, subir a meta e abrir a lição 2); o evento rejeitado antes foi perdido (precisa refazer a lição); `tsc` do web no estado final só rodou antes do teste novo de fixture; o aviso na tela quando o sync rejeita um evento de forma definitiva (hoje o XP some sem explicação) segue como pendência de UX; nada commitado.

## VL-0052 — Teste manual da F1-24 e F1-11 com a API real (fechamento)
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-24 e F1-11 (fechadas); roteiro de 8 passos
- **Agentes:** agente principal (passos 7 e 8 no Chrome), usuário (passos 1 a 6, relato)
- **Usuário (staging, `teste+1@exemplo.com`):** claim levou o progresso e a mensagem apareceu no login; logout limpo OK; logout com pendência OK (rede offline, "Há progresso que ainda não foi enviado"); anti-enumeração OK; offline-first OK (lições offline, recarga, sync ao voltar). API: `POST /v1/sync` com `accepted:1` na lição e no claim (log do `cifrai-api-1`).
- **Passo 7 (eu, `https://localhost:8443`, certificado aceito pelo usuário, contas `teste+2` e `teste+3`, senha de teste gerada e mantida só no scratchpad):** conta A concluiu a lição 1 com `/v1/sync` bloqueado por stub de `fetch` (evento ficou pendente: 0 eventos de A no banco); sessão de A apagada no banco; login como B → "Este aparelho tem progresso de outra conta" ("Há 1 registros…"); **Cancelar** voltou ao formulário (e-mail mantido, senha limpa); **Apagar e entrar** entrou como B com a trilha zerada. `sessions.revoked_at` preenchido após o logout (B e `teste+1`).
- **Passo 8 (iframe de 360 px na mesma origem, a janela do Chrome não redimensiona; o `resize_window` não mudou o viewport):** sem overflow horizontal; erros de campo com `aria-describedby`, `aria-invalid`, foco no primeiro campo inválido; ordem de Tab lógica (pular conteúdo, menu, Google, nome, e-mail, senha, mostrar senha, data, criar conta, links). **Defeito achado:** campo de senha com 135 px (e-mail 309 px) por causa do botão "Mostrar senha" ao lado. **Correção:** `.field__control` com `flex-wrap` e `.field__input` com `flex: 1 1 12rem` (`styles.css`); medido depois: senha 309 px, botão abaixo (48 px de altura), sem overflow.
- **Comandos:** `prettier --check` OK no CSS; a suíte do web (564 testes) rodou antes desta mudança de CSS.
- **NÃO VERIFICADO:** leitor de tela de verdade (só a árvore de acessibilidade/atributos ARIA); celular real; Tab físico dentro do iframe (a ordem foi calculada pelo DOM, não por teclas); suíte do web e `pnpm validate` completos depois do ajuste de CSS; botão do Google em celular real; plural "1 registros" na tela de outra conta (texto errado, pendente); aviso na tela quando o sync rejeita um evento de forma definitiva; contas `teste+2` e `teste+3` ficaram no banco de dev; nada commitado.

## VL-0053 — Aplicação da skill `lean-agentic-project` ao CifrAI
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** adoção da skill (pedido do usuário); o pacote `lean-agentic-project.skill` foi extraído num diretório isolado, lido por inteiro (SKILL.md, 3 referências, `init_project.sh`, templates, 4 agentes, 4 comandos) e depois apagado da raiz e do scratchpad. Nada do pacote foi executado (o `init_project.sh` não foi rodado: criaria estrutura duplicada).
- **Aplicado (o que cabia no projeto):** `.claude/settings.json` (allow de leitura/gates, `ask` para `git commit`/`git push`/`ssh`, deny de `.env`, `.mcp.json`, `secrets/`, `rm -rf` e `push --force`); comandos `/start`, `/handoff`, `/validate` (→ `qa-validator`, `pnpm validate`) e `/review` (→ checklist + `security-reviewer`); `docs/review-checklist.md` adaptado ao CifrAI; `CLAUDE.md` seção 12 (commit/push só com autorização após os gates, produção somente leitura, segredos e MCP externo sanitizado, orçamento de contexto, retorno de subagente ≤ 15 linhas) e protocolo da seção 1 (ler só `task_state.md` + `tail` do log); seções 6 e 7 do `CLAUDE.md` movidas para `docs/postgres.md` e `docs/infra-docker.md` (texto íntegro, resumo e ponteiro no lugar; `postgres-db` e `devops-infra` mandam ler o doc primeiro; `AGENTS.md` atualizado); `task_state.md` de 19,9 KB para 10,3 KB (30 linhas `[x]` e notas antigas em `docs/historico-tarefas.md`); `secrets/` no `.gitignore`.
- **Descartado (e por quê):** Makefile (o projeto usa `pnpm validate`); agentes `architect`, `implementer`, `validator`, `reviewer` (os 9 agentes do projeto já cobrem); `docs/state/*`, `architecture.md`, `runbook.md`, ADR-0001 (já existem `task_state.md`, `validation_log.md`, `docs/adr/` e `docs/runbooks/`); a linha `*.sql` do `.gitignore` (ignoraria `db/migrations`); `CLAUDE.md` ≤ 30 linhas (ficou em ~165, o alvo da skill é irreal para este projeto).
- **Comandos executados:** `pnpm lint` e `pnpm typecheck` (4 pacotes) sem erros; `pnpm --filter web test` 49 arquivos / 564 testes; `pnpm content:validate` OK (0 unidades); `prettier --check .` OK; `python3 -c json.load` do `settings.json` OK.
- **Também neste commit:** correções do teste manual (VL-0051 e VL-0052): erros de data de nascimento, texto neutro de e-mail já usado, campo de senha em 360 px, `packages/content/dev-units` + `CONTENT_DIR` do `compose.dev.yaml`, e os registros VL-0050 a VL-0052.
- **NÃO VERIFICADO:** se o harness carrega os comandos e as permissões novas (precisa de uma sessão nova: o usuário vai dar `/clear`); `pnpm validate` completo e CI depois do commit; o efeito real no consumo de contexto (não medido); `deny` de `Read(./.env)` contra leitura por `cat` no Bash (o deny cobre a ferramenta Read, não o shell).

## VL-0054 — F2-01: Unidade 0 (Conhecendo o violão e como segurar)
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F2-01 (segue `[~]`: falta revisão do usuário/professor)
- **Agentes:** pedagogy-content
- **Entregue:** `packages/content/units/u00.json` (curso `c01`): u00.l01 partes do violão (concept), l02 sentar e segurar (technique), l03 polegar e dedos curvos (technique), l04 mãos, unhas e rotina (technique), l05 revisão (review). 41 exercícios (`multiple_choice`, `match_pairs`, `order`, `practice_timer`), XP total 100. `safetyNotice` em l02 a l04; `source` `original` em todas, creditando Carlevaro/Tárrega como inspiração conceitual (redação própria, sem trechos). Sem música, sem letra. Schema não alterado; `dev-units` e `compose.dev.yaml` intocados.
- **Comandos executados:** `pnpm content:validate` → OK, 1 unidade, 5 lições, 41 exercícios, XP 100; `pnpm --filter @cifrai/content test` → 41 testes passam; `eslint .` (pacote) sem problemas; `prettier --check packages/content` OK (após `--write` no u00.json).
- **NÃO VERIFICADO:** revisão por professor de violão (postura, polegar, perna de apoio, unhas) e por fisioterapeuta quanto a ergonomia; teste de leitura A2; renderização na UI (nenhum exercício foi aberto no app); `pnpm validate` completo; nada commitado.
- **Pendências:** (1) `source` não tem campo para "referências pedagógicas" separado de música: usei `kind: original` com a referência no texto; (2) sem tipo de exercício com imagem/foto de postura (usei texto); (3) o `CONTENT_DIR` do `compose.dev.yaml` ainda aponta para `dev-units`; ao adotar `units/` no dev, remover o override; (4) F2-10 deve revisar os avisos.

## VL-0055 — F1-12: E2E Playwright (abrir → lição → XP → meta/streak)
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-12 (fechada). Specs e config escritos pelo `qa-validator`; seletores ajustados por mim depois que o usuário instalou as libs do Chromium (`playwright install-deps`).
- **Dependência nova:** `@playwright/test@^1.65.2` (devDependency do web). Justificativa: runner E2E pedido pelo ADR-0003/CLAUDE.md; Apache-2.0; mantido pela Microsoft; o browser fica em `~/.cache/ms-playwright`, fora do repo.
- **Ajustes após a 1ª execução real:** regex do XP de hoje ("XP de hoje: N XP"), exercício de ordenar (Verificar só habilita após mover um item), `practice_timer` ("Consegui" é radio e exige Verificar), parâmetro `use` do fixture renomeado (regra `react-hooks/rules-of-hooks`), `vite.config.ts` com `test.include` restrito a `src/**` para o Vitest não pegar o spec E2E.
- **Comandos executados (reais):** `pnpm --filter @cifrai/web run test:e2e` → 2 passed (mobile-360x640 e desktop-1280x800, ~13,5 s; convidado, `/api/**` abortado, vite próprio na porta 5199, nada toca o stack dev); `pnpm run lint` (web) sem problemas; `tsc -p tsconfig.json` OK (agora inclui `e2e` e `playwright.config.ts`); `prettier --check` OK; `pnpm test` (web) 49 arquivos / 564 testes; `pnpm run build` (web) OK.
- **NÃO VERIFICADO:** `pnpm validate` completo e CI (o Playwright não entrou no `validate` nem na CI; a CI precisa de `playwright install --with-deps chromium`); Firefox/WebKit; fluxo com API real/logado; fluxo de erro nos exercícios (o teste só responde o primeiro item, não confere acerto); teclado/leitor de tela; nada commitado.

## VL-0056 — E2E Playwright no `pnpm validate --e2e` e na CI
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** pendência do VL-0055 (integrar o E2E ao `validate` e à CI)
- **Mudanças:** `infra/scripts/validate.sh` ganhou a flag `--e2e` (opt-in local: exige Chromium e libs do sistema; etapa `e2e (Playwright)` depois do build web); `.github/workflows/ci.yml` instala o Chromium (`playwright install --with-deps chromium`) e roda `pnpm validate --e2e` no job `validate`; `CLAUDE.md` seção 4 documenta a flag.
- **Comandos executados (reais):** `bash -n infra/scripts/validate.sh` OK; `yaml.safe_load` do `ci.yml` OK; `pnpm validate --e2e` local → RESULTADO OK: format:check 7s, lint 11s, typecheck 16s, test 69s, content:validate 1s, web build 11s, e2e (Playwright) 18s, docker build dev 184s, docker build prod 123s.
- **NÃO VERIFICADO:** o job do CI no GitHub (o workflow só roda após commit e push, que dependem de autorização); tempo do `--with-deps` no runner e limite de 25 min do job; `--stack` e `--db` nesta sessão; nada commitado.

## VL-0057 — F1-26/F1-27: ADR-0007 (suíte de administração e exclusão de conta pelo usuário), só desenho
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-26 (segue `[~]`, fase de desenho) e F1-27 (desenho incluído a pedido do usuário). Nenhum código de produto alterado.
- **Agentes:** gemini-architect
- **Entregue:** `docs/adr/0007-suite-de-administracao.md` (status: proposto). Decisões: `admin_accounts` separada de `users` com argon2id + TOTP obrigatório (anti-replay, segredo cifrado), sessão 15 min/8 h e step-up; origem `admin.<domínio>` e serviço `admin-api` da mesma imagem sob `profiles: [admin]`; papel `cifrai_backoffice` só com views sanitizadas e funções `SECURITY DEFINER` que agem e auditam na mesma transação; `admin_audit_log` com REVOKE + gatilho + hash encadeado ancorado no backup; `user_auth_events`/`sync_batches` com IP/UA por 90 dias; reset de progresso por arquivo + `progress_epoch` + rejeição `PROGRESS_RESET` (emenda ao ADR-0002) com desfazer em 30 dias por replay; exclusão (titular e admin) com reautenticação, `EXCLUIR`, janela de 7 dias, anonimização de logs e `deletion_ledger` para reaplicar após restore.
- **Lido para o desenho:** `task_state.md` (F1-26, F5-06), ADR-0002 (trechos), ADR-0004, ADR-0005, ADR-0006, `docs/postgres.md`, `docs/infra-docker.md`, migrações V001/V003/V004/V006/V010/V011, `infra/postgres/init/01-roles.sh`, `infra/caddy/Caddyfile` e `Caddyfile.web` (CSP), `apps/web/vite.config.ts` (workbox), `packages/shared/src/sync.ts` (códigos de rejeição), lista de plugins em `apps/api/src/app.ts`.
- **Segunda opinião:** NÃO obtida. MCP do Gemini: `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.0-flash` → 404 (descontinuados); `gemini-3.8-flash` → 503 (alta demanda) em 2 tentativas. Briefing enviado só com estrutura sanitizada (sem segredos, hosts, IPs nem dados pessoais). Pendência: repetir antes de aceitar o ADR.
- **Comandos executados:** nenhum gate (só documentação).
- **NÃO VERIFICADO:** qualquer implementação; se `admin.localhost` funciona com o certificado interno do Caddy no navegador do usuário; se o túnel Cloudflare/Access aceita o hostname admin; viabilidade do replay de projeções (não existe função de rebuild hoje); custo de RAM do container extra; prazos de retenção (90 dias de logs, 5 anos de auditoria, 30 dias de backup) sem validação jurídica; revisão do `security-reviewer`.

## VL-0058 — F1-26.0: segunda opinião do Gemini sobre o ADR-0007
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-26.0 (parcial). `list_models` mostrou `gemini-3.8-flash` ativo; `generate_text` nele respondeu (os 2.x seguem com 404 desde o VL-0057).
- **Enviado ao MCP:** só a estrutura do desenho (resumo em texto), sem segredos, hosts, IPs, dados pessoais nem código.
- **Resultado:** 5 pontos de crítica anexados ao ADR-0007 com a avaliação do agente principal; status do ADR segue "proposto".
- **Também verificado:** CI da `main` no push do E2E (commit `ece6935`): `completed success`, 3m36s (resolve o "NÃO VERIFICADO" do VL-0056 sobre o job no GitHub e o limite de 25 min).
- **NÃO VERIFICADO:** a qualidade das recomendações do Gemini (uma só consulta, modelo "flash", sem leitura do código); nenhuma decisão tomada; nada commitado desta entrada.

## VL-0059 — ADR-0007 aceito: decisões do usuário sobre a suíte de administração
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-26.0 (fechada). O usuário respondeu "sigo com seus pontos" às duas decisões em aberto.
- **Registrado no ADR-0007** (seção "Decisões finais", que prevalece sobre o texto antigo): plugin admin na mesma API com Cloudflare Access obrigatório em prod; `SECURITY DEFINER` mantido com `search_path` fixo e teste que o exige; eventos offline órfãos no reset; ledger com HMAC; hash encadeado mantido. Fatias F1-26.6 e F1-26.7 reescritas no `task_state.md`.
- **Comandos executados:** `prettier --check` dos três arquivos (abaixo).
- **NÃO VERIFICADO:** o corpo antigo do ADR ainda descreve o serviço `admin-api` separado e a origem `admin.<domínio>` em várias seções (a seção de decisões finais prevalece, mas o texto não foi reescrito por inteiro); nenhuma implementação; prazos de retenção sem validação jurídica.

## VL-0060 — F1-26.1: migrações V012..V015 e papel `cifrai_backoffice` (ADR-0007)
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-26.1 (concluída). **Agente:** postgres-db
- **Entregue:** `db/migrations/V012..V015` (colunas `disabled_at`/`deletion_scheduled_for`/`progress_epoch`; `user_auth_events`, `sync_batches`; `progress_resets`, `progress_events_archive`, `deletion_ledger`; `admin_accounts`, `admin_sessions`, `admin_audit_log` com gatilhos de imutabilidade e hash encadeado; 6 views `admin_v_*`), papel `cifrai_backoffice` em `infra/postgres/init/01-roles.sh` (opcional por `PG_BACKOFFICE_PASSWORD`), `infra/postgres/init/lib/backoffice-grants.sql`, `infra/scripts/add-backoffice-role.sh`, `docs/runbooks/papel-backoffice.md`, `db/tests/admin-privileges.mjs` (nova etapa `db admin-privileges` em `validate.sh`), `compose.yaml`/`.env.example` (variável nova), `db/README.md`.
- **Achado dos testes:** a 1a execução falhou porque os default privileges deram `SELECT` ao `cifrai_app` nas views `admin_v_*`; corrigido com `REVOKE ALL` na V015 (a V015 ainda não era aplicada em lugar nenhum). Uma 2a falha foi só expectativa errada do teste (view não atualizável devolve `55000`).
- **Comando 1:** `pnpm validate --db` (Postgres efêmero `cifrai-dbtest`). **Resultado:** `RESULTADO: OK, todas as etapas passaram` — format, lint, typecheck, test, content:validate, web build, docker build dev/prod, db postgres efemero, db flyway migrate/validate (15 migrações, V001..V015 do zero), db app-privileges, db admin-privileges (0 FAIL), db progress-model, db integracao da API.
- **Comando 2 (sobre o estado anterior):** projeto efêmero `cifrai-dbprev`: `migrate -target=011` (sem o papel; init avisou) → `migrate` (V012..V015 aplicadas sobre V011) → `validate` ok → `add-backoffice-role.sh` rodado 2x (idempotente) → `cifrai_backoffice` com `SELECT` só nas 6 views; `has_table_privilege(backoffice, users, SELECT)=f`, `(app, admin_v_users, SELECT)=f`. Projeto removido (`down -v`); `cifrai-*` do stack dev e `arasuper-app`/`proxy-nginx` intocados.
- **Provado (admin-privileges.mjs):** `cifrai_app` sem nenhum privilégio nas 6 tabelas admin e nas views, só `INSERT` em `user_auth_events`/`sync_batches`; `cifrai_backoffice` lê as views, sem privilégio em tabelas base, sem DDL, sem `lo_*`, sem executar `admin_audit_hash`; views sem as 4 colunas sensíveis; `UPDATE`/`DELETE`/`TRUNCATE` em `admin_audit_log` falham como `cifrai_mig` (SQLSTATE `CA001`); cadeia (`chain_seq`, `prev_hash` = `row_hash` anterior, valores do inserter sobrescritos, `admin_audit_hash` recalcula); toda função do schema fixa `search_path`.
- **NÃO VERIFICADO:** funções `SECURITY DEFINER` (F1-26.2); `verify-audit` e concorrência real do gatilho de hash (só 2 inserts sequenciais); desempenho das views em volume (`admin_v_metrics_daily` varre `users`/`daily_activity`, sem `EXPLAIN`); adulteração por superusuário (fora do desenho); `init` em volume vazio COM `PG_BACKOFFICE_PASSWORD` em produção (`INIT_ENV=production`) — só o caminho efêmero com senha foi exercitado; `backup.sh`/`restore.sh` com as tabelas novas (`test-backup-restore.sh` não rodado); stack dev real não migrado (V012+ ainda pendente lá; `pnpm validate --stack` não rodado).

## VL-0061 — F1-26.2: funções SECURITY DEFINER da suíte de administração (V016, ADR-0007)
- **Data:** 2026-12-06 (fuso de referência: America/Rio_Branco)
- **Tarefa:** F1-26.2 (concluída). **Agente:** postgres-db
- **Entregue:** `db/migrations/V016__create_admin_security_definer_functions.sql` (20 funções `bo_*`, 3 `sync_*`, 5 `int_*`; colunas `users.deletion_requested_at/deletion_source`, `user_progress_state.rebuild_pending`, `admin_audit_log.pii_salt/pii_digest/expunged_at`; hash da auditoria v2 e gatilho de imutabilidade com a única exceção do expurgo LGPD), `infra/postgres/init/lib/backoffice-grants.sql` (reaplica `GRANT EXECUTE` nas `bo_*`), `db/tests/admin-functions.mjs` (novo, ligado ao `infra/scripts/validate.sh`), docs (`db/README.md`, runbook do papel, notas no ADR-0007). Pendências da F1-26.1 resolvidas: (a) `sync_get_reset_state`, `sync_archived_event_ids`, `sync_archive_orphan_events` com `EXECUTE` só ao `cifrai_app`, sem GRANT em tabela; (b) `bo_login_lookup`, `bo_login_record_attempt`, `bo_totp_accept_step`, `bo_recovery_code_consume`, `bo_session_create/validate/revoke/stepup`, `bo_account_create/activate` só ao `cifrai_backoffice`. Desvio da F1-26.1 (FK `ON DELETE SET NULL` em `user_auth_events`/`sync_batches`) **aceito**, motivo no ADR-0007 (rede de segurança LGPD para `DELETE FROM users` comum).
- **Comando 1 (estado anterior):** projeto efêmero `cifrai-dbtest`: `migrate -target=015` (V001..V015), `admin-privileges.mjs` verde sobre V015, depois `migrate` (V016 aplicada sobre V015; a 1a tentativa falhou com `42601` por `pg_catalog.extract(...)` e foi desfeita por inteiro, o que prova o DDL transacional) e `validate` ok. Reaplicado `backoffice-grants.sql` (idempotente: 20 funções `bo_*` executáveis pelo backoffice). Projeto removido (`down -v`).
- **Comando 2:** `pnpm validate --db` (do zero). **Resultado:** `RESULTADO: OK, todas as etapas passaram` — format, lint, typecheck, test, content:validate, web build, docker build dev/prod, db postgres efêmero, db flyway migrate/validate (16 migrações), db app-privileges, db admin-privileges, db admin-functions (0 FAIL), db progress-model, db integração da API. (Node v20 local, aviso do script; o projeto exige 24.)
- **Provado (admin-functions.mjs, ~167 checagens, papéis reais em conexões separadas):** varredura de `pg_proc` falha se função do projeto não fixar `search_path = pg_catalog, pg_temp`, for executável por PUBLIC, for DEFINER de outro dono ou contiver `EXECUTE` (com controle negativo: função ruim criada e revertida é detectada); `bo_*` só do backoffice, `sync_*` só do app, `int_*` de ninguém; backoffice sem acesso a `admin_accounts`/`admin_sessions`; recusas (sem step-up, step-up de 6 min, motivo curto/longo/vazio/espaços, viewer, sessão de outro admin, alvo inexistente) auditam `denied` e não alteram dados; revogar, desativar/reativar, reset (eventos para o arquivo com `server_seq` original, projeções apagadas, epoch e `state_version` +1), desfazer (eventos de volta, `rebuild_pending`, órfão mantido, `ALREADY_UNDONE`, `UNDO_WINDOW_EXPIRED`, `RESET_PURGED`), purga (90/365/30 dias), agendar/cancelar/executar exclusão (ledger por HMAC, logs anonimizados, auditoria do alvo expurgada, cascata); **erro forçado** (gatilho que falha na auditoria e outro que falha no meio da ação): nada persiste, nem ação sem auditoria nem auditoria sem ação; UPDATE (inclusive no formato do expurgo), DELETE e TRUNCATE na auditoria falham como `cifrai_mig` (`CA001`); cadeia de hash inteira conferida em 180 linhas, 18 expurgadas.
- **NÃO VERIFICADO:** concorrência real (sync em paralelo com reset/exclusão e a ordem de locks `user_progress_state` → `users`; só raciocínio, sem teste de deadlock); desempenho/`EXPLAIN` de reset, desfazer e purga em volume; a reprojeção do desfazer (F1-26.3: aqui só `rebuild_pending`); `verify-audit` como comando (a conferência da cadeia foi feita no teste); expurgo da auditoria depende de `session_user <> current_user` (mantido por desenho; superusuário fora do modelo); retenção de 5 anos da auditoria não é aplicável (tabela append-only; pendência F5-06/F1-26.9); `init` em volume vazio de produção com `PG_BACKOFFICE_PASSWORD`; `backup.sh`/`restore.sh` com V016; revisão do `security-reviewer` (F1-26.9); stack dev real não migrado (V012..V016 pendentes lá). O teste `admin-functions.mjs` deixa linhas na auditoria (imutável): só para Postgres efêmero.
