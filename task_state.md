# task_state.md — CifrAI

> Fonte da verdade do que está aberto. Leia antes de agir; atualize ao terminar. Tarefas `[x]` vão para `docs/historico-tarefas.md` (continuam exigindo entrada no `validation_log.md`).
> Legenda: `[ ]` pendente · `[~]` em andamento · `[x]` concluído (exige entrada no `validation_log.md`) · `[!]` bloqueado

**Última atualização:** 2026-12-12
**Fase atual:** F1 — Núcleo do produto (F0 concluída)
**Concluída em 2026-12-06:** MIG-PG, migração Oracle→PostgreSQL (ADR-0005; PR #6 mergeado na `main`, merge commit 0a0a688, CI da `main` verde com imagens publicadas; Oracle desligado pelo usuário; VL-0041 a VL-0047). Produção preparada (VL-0048): `compose.prod.yaml`, `deploy.sh`/`rollback.sh` e backup agendado por systemd; falta provisionar a VM, escolher o destino do backup fora da VM e gerar o par `age` fora dela. Opcional: etapa 4 (multi-processo e carga). **F1-24 e F1-11 fechadas em 2026-12-06 (VL-0052).** **Próxima tarefa:** F2 (conteúdo; F1-12 fechada, VL-0055). Pendências de UX: aviso quando o sync rejeita evento de vez; plural "1 registros". Afinador (F3-02/F3-04) aguarda o teste do usuário; F1-03/F1-15 quando o usuário quiser
**Ambiente:** VM dev (PostgreSQL 17 em container, ADR-0005; staging em https://cifrai.feliperalab.com) · VM prod: ainda não provisionada

## Regras de uso
1. Uma tarefa `[~]` por vez por agente.
2. Cada tarefa tem ID estável (`F0-01`). Não renumerar.
3. Ao concluir: marcar `[x]`, referenciar a entrada do log (`VL-000X`).
4. Bloqueio: marcar `[!]` e descrever em "Bloqueios".

---

## F0 — Fundação
_Sem tarefas abertas. Concluídas em `docs/historico-tarefas.md`._

## F1 — Núcleo do produto (MVP sem áudio)
- [ ] F1-03 `frontend-ui` Componente `Fretboard` interativo (tocar casas para montar acorde)
- [~] F1-09 `frontend-ui` Trilha de unidades (mapa estilo Duolingo), perfil, meta diária, streak (VL-0028, aguarda verificação visual do usuário)
- [ ] F1-15 `pedagogy-content` + `frontend-ui` Exercícios de identificar acorde: mostrar a cifra e perguntar o nome (e o inverso, diagrama → nome), cifra ↔ nome (Sol, Lá…). Estende o schema (mídia de acorde em `multiple_choice`); alinhar com F1-05 e F2-03. Sugestão do usuário em 2026-11-15
- [~] F1-26 `backend-api` + `frontend-ui` + `postgres-db` + `security-reviewer` Suíte de administração web, rota não listada no app (sem link no menu, fora do precache do SW, `noindex`): painel de cadastros (lista, busca, filtros, detalhe da conta), logs de usuário (eventos de sync, logins, falhas, IP/UA com retenção definida), métricas (cadastros por dia, ativos, XP, lições), limpeza de progresso de uma conta a pedido (com confirmação dupla, motivo e backup/auditoria), e demais ferramentas (revogar sessões, desativar/excluir conta, reenviar/ajustar dados). Requisitos: papel `admin` separado da conta de usuário (ADR novo), autenticação forte (MFA/TOTP) e sessão curta, rate limit, trilha de auditoria imutável de toda ação administrativa, papel de banco próprio com privilégios mínimos, acesso opcional atrás do Cloudflare Access; alinhar com F5-06 (LGPD, exclusão de conta) e consultar `gemini-architect` antes do desenho. Pedido do usuário em 2026-12-06
- [ ] F1-27 `backend-api` + `frontend-ui` + `postgres-db` + `security-reviewer` Exclusão de conta pelo próprio usuário, no perfil: ação "Excluir minha conta" com reautenticação (senha ou Google), confirmação explícita (digitar texto) e aviso do que se perde; rota `DELETE` autenticada que apaga/anonimiza dados pessoais (e-mail, nome, data de nascimento, eventos, sessões), revoga todas as sessões, limpa o progresso local do aparelho e trata o login com Google; definir o que fica (logs/auditoria anonimizados, prazo de retenção e de backups) junto com F5-06 (LGPD) e a trilha de auditoria da F1-26; e-mail de confirmação opcional e janela de arrependimento a decidir. Pedido do usuário em 2026-12-06
- [~] F1-26.6 `backend-api` plugin admin (`/admin-api`) na API atual e CLI. Dividida em duas fatias: **A (feita, aguarda gate e `security-reviewer`):** config `ADMIN_*`/`DELETION_HMAC_KEY`, pool `cifrai_backoffice`, login e-mail+senha+TOTP/recovery, sessão 15 min/8 h, cookie `__Host-` Strict, CSRF, rate limit/lockout, step-up e guard `requireStepUp`, CLI `admin:bootstrap`, `GET /admin-api/me` e `/health`, testes (VL-0071). **B:** ver F1-26.6b
- [~] F1-26.6b `backend-api` (fatia B da F1-26.6), dividida em duas rodadas. **B1 (feita, aguarda gate e `security-reviewer`; VL-0073):** `bo_admin_get` no lugar do cache de e-mail (reinício da API não derruba mais a sessão); leituras por views `admin_v_*`: `GET /admin-api/users` (busca, filtros, cursor, e-mail mascarado), `/users/:id` (e-mail completo, auditado `admin.read`), `/users/:id/{auth-events,sync-batches,sessions,progress-resets}` (auditados) e `/metrics/daily`. **Pendência de banco (`postgres-db`, entregue na V019, VL-0074; a API ainda usa a view/cache):** não havia view do `admin_audit_log` (nem `SELECT` ao backoffice), então a rota de leitura da auditoria ficou de fora; e `admin_v_metrics_daily` faz varredura completa (ver VL-0073). **B2:** ver F1-26.6d
- [~] F1-26.6d `backend-api` (RODADA B2 da F1-26.6b), dividida em duas rodadas. **Rodada 1 (feita, aguarda gate e `security-reviewer`; VL-0075):** `/metrics/daily` sobre `bo_metrics_daily` (CA401 -> 400 `INVALID_RANGE`); `GET /admin-api/audit` sobre `bo_audit_list` (cursor opaco, sem hash/sal/IP); ações destrutivas atrás de CSRF + `createRequireStepUp` + `Idempotency-Key` + `reason` (reset de progresso e desfazer, desativar/reativar, revogar sessões, agendar exclusão com `source='admin'` e cancelar), com limite por admin e por IP; testes unitários e de integração. **Rodada 2:** ver F1-26.6f
- [~] F1-26.6f `backend-api` (RODADA 2 da F1-26.6d; feita, aguarda gate de CI e `security-reviewer`; VL-0077; V020 criada) agendador que chama `AccountDeletionExecutor.runDue()` (cadência curta, "excluir agora" do admin) e a purga `bo_purge_expired_logs`; CLI `reapply-deletions`/`reset-totp`/`verify-audit`; idempotência durável das ações do admin se o `postgres-db` entregar tabela (hoje em memória do processo)
- [~] F1-26.7 `devops-infra` Cloudflare Access obrigatório em prod para `/admin` e `/admin-api`, rota e cabeçalhos no Caddy, `globIgnores` do SW, `backup.sh` com âncora do hash, runbook de restore **Feito (VL-0078, aguarda `pnpm validate` completo com o web da F1-26.8 e `security-reviewer`):** bloco Caddy do admin, 403 sem Access em prod, compose/env, `globIgnores`, âncora no `backup.sh` + `verify-audit-anchor.sh`, `docs/runbooks/admin-deploy.md`. Falta validar com Cloudflare/Postgres reais.
- [~] F1-26.8 `frontend-ui` Telas do admin (login+TOTP, contas, detalhe, logs, métricas, ações com confirmação dupla; 2ª entrada do Vite, sem SW, `noindex`) e, no app, tela de exclusão de conta (F1-27) e aviso de progresso reiniciado **Feito (VL-0079, aguarda `input` do Vite para `dist/admin/index.html`, revisão e E2E F1-26.10).**
- [~] F1-26.9 `security-reviewer` Revisão completa antes de ligar o perfil admin em prod (SECURITY DEFINER, TOTP, auditoria). **Devops A2 (papel ops, scripts, compose, runbooks): VL-0087. Devops: M3 (Caddy /assets estrito) e B6 (backup exige envio da âncora em prod) corrigidos, VL-0084.** **Backend (VL-0083): A1 agendador desacoplado do admin, M4, B2, B4, B5, B10 corrigidos; A2/M1/B3 na API/CLI feitos (VL-0086, integração não executada); falta nova rodada de revisão.** **Revisão feita (VL-0081, `docs/seguranca/revisao-f1-26-9.md`): BLOQUEIA; aguarda correções** de A1 (exclusão/purga acopladas ao admin, desligadas por padrão) e A2 (credencial e chaves do back-office no env da API pública; funções de CLI no mesmo papel), mais M1-M5, e nova rodada de revisão **Postgres (VL-0082): V021 com A2 (papel `cifrai_backoffice_ops`), M1 e B1 prontas e testadas em efêmero; B3 e `bo_account_create` com papel explícito pendentes; fiação API/compose/lib de grants e senha do ops: próxima rodada.**
- [ ] F1-26.10 `qa-validator` Critérios do ADR-0007, E2E 360×640 e `validate --db --stack`

## F2 — Conteúdo do curso 1 (violão básico)
- [~] F2-01 `pedagogy-content` U0 Conhecendo o violão e como segurar (postura, posição do polegar). Entregue `units/u00.json` (5 lições, 41 exercícios, VL-0054); aguarda revisão do usuário/professor
- [ ] F2-02 `pedagogy-content` U1 Afinação e as 6 cordas (nomes, ordem, afinação por ouvido)
- [ ] F2-03 `pedagogy-content` U2 Notas e cifras (A–G ↔ Lá–Sol, # e b, m, 7, mnemônicos)
- [ ] F2-04 `pedagogy-content` U3 Mão esquerda: soltar os dedos (numeração, "aranha", pressão e posição perto do traste)
- [ ] F2-05 `pedagogy-content` U4 Primeiros acordes (Em, Am, E, A, D) e trocas
- [ ] F2-06 `pedagogy-content` U5 Mão direita: pulso e batidas básicas; incluir exercícios de pizzicato (palma abafando perto do cavalete), base Carlevaro/Tárrega
- [ ] F2-07 `pedagogy-content` U6 Primeiras músicas fáceis (domínio público/folclore + progressões)
- [ ] F2-08 `pedagogy-content` U7 Mais acordes (C, G, Dm, D7, G7) e leitura de cifra completa
- [ ] F2-09 `pedagogy-content` U8 Dedilhado básico (p-i-m-a) e padrões iniciais
- [ ] F2-10 `pedagogy-content` Revisão de segurança/ergonomia de todo o conteúdo (avisos de dor/pausas)
- [ ] F2-11 `pedagogy-content` + `frontend-ui` + `audio-dsp` Módulo de teoria musical e trilha de acordes das 3 músicas (só quando formos mexer nos exercícios; pedido do usuário em 2026-12-06). Material de referência em `docs/exercicios/` (fotos de lousa e 3 imagens de acordes): são só exemplos, **redesenhar tudo** como diagramas SVG próprios, sem usar as imagens. Ordem sugerida: partes do violão e numeração dos dedos (MD: p-i-m-a, ME: 1-4) → cordas e notas (C D E F G A B = Dó…Si) → tom e semitom, escala maior → acorde como junção de notas de uma escala → E/Em (um dedo de diferença) → Am, Dm, C → G, D, B7 → campo harmônico (famílias C, D, G; graus I a VII) → dedilhado p-i-m-a e batida. Cada acorde: exercício de reconhecer, montar no braço e ouvir o som reproduzido (F1-03, F1-15, F3-02). Três trilhas, cada uma prepara os acordes de uma música: (1) D e Em, (2) E e B7, (3) Am, Dm e G. As músicas são protegidas por direitos autorais: usar só a progressão de acordes e o padrão rítmico, sem letra (CLAUDE.md seção 10)

## F3 — Áudio
- [ ] F3-01 `audio-dsp` Metrônomo preciso (AudioContext, agendamento antecipado) com contagem visual
- [~] F3-02 `audio-dsp` Tons de referência das 6 cordas (E2 A2 D3 G3 B3 E4). VL-0034/VL-0036: tom agora é a corda dedilhada dos exercícios (repete 5×, 12,5 s), com baixo; aguarda o usuário ouvir de novo
- [~] F3-03 `audio-dsp` Afinador por microfone (AudioWorklet + detecção de pitch), tolerância ±5 cents. Módulo entregue sem UI em `apps/web/src/audio/tuner/` (YIN, `TunerTracker`, worklet, captura de microfone; 65 testes novos, números do relatório do agente). VL-0033 (validado offline: lint, tipos, 307 testes web, build). Falta: worklet e microfone nunca rodaram em navegador, UI e `useTuner` (F3-04); ajuste de `minRms`/clareza só com violão real (F4-03)
- [~] F3-04 `frontend-ui` UI do afinador e exercício "afine a corda". VL-0034/VL-0036/VL-0038: tela `/afinador` agora é o headstock com tarraxas animadas, modo contrabaixo e 12ª casa, painel de leitura fixo abaixo do headstock e colado ao menu; aguarda o usuário olhar 360, 768 e 1280 px e conferir o sentido do giro; o exercício "afine a corda" não entrou (estender o schema de `packages/content`, junto da F2-02)
- [~] F3-07 `audio-dsp` Precisão do afinador nas cordas Mi grave (6ª, 82 Hz) e Mi agudo (1ª, 330 Hz), que "bugam" no celular (relato do usuário em 2026-12-07): reproduzir com sinais sintéticos (fundamental fraca por filtro do microfone do celular, ataque inarmônico, decaimento), corrigir erros de oitava e o piscar causado pelo reset do histórico, modo diagnóstico copiável na tela, seletor de referência A4 (430 a 450 Hz). Rodada 1 pronta (VL-0063) e rodada 2 pronta (VL-0065: gate de ataque, `calc_ms` real via Date.now, buffer de 600 leituras); aguardando o usuário repetir a captura no celular
- [~] F3-08 `audio-dsp` Som do baixo e das cordas graves mais natural e presente no celular (relato do usuário em 2026-12-07: timbre artificial e pouca presença): melhorar a síntese (corpo, excitação, dispersão, decaimento por nota, sub-harmônico controlado) com 2 ou 3 variantes numa tela de dev para o usuário ouvir e escolher; amostras reais só se a síntese não bastar (licença e fonte registradas, peso do app). Rodada 1 pronta (VL-0064): variantes `natural`/`presence`/`phone` em `/dev/audio`; aguardando o usuário ouvir no celular e escolher (padrão segue o som atual). Retorno do usuário: violão bom, baixo "meio metalizado". Rodada 2 pronta (VL-0067): síntese modal só do baixo (`bassRound`/`bassWarm`/`bassPhone`, agudos decaem rápido); falta o usuário ouvir em `/dev/audio` (grupo Baixo) e escolher; depois ligar o padrão em `session.ts` com carga lazy
- [ ] F3-05 `audio-dsp` Exercício de ritmo: bater no tempo com o metrônomo (toque na tela)
- [ ] F3-06 `audio-dsp` (pesquisa) Viabilidade de reconhecer acorde tocado via microfone

## F4 — Mobile (APK)
- [ ] F4-01 `frontend-ui` Auditoria PWA (Lighthouse), instalável, ícones, splash
- [ ] F4-02 `devops-infra` Projeto Capacitor, permissão de microfone, build APK debug
- [ ] F4-03 `qa-validator` Teste em aparelho real Android (áudio, latência, offline, botão voltar)
- [ ] F4-04 `security-reviewer` Revisão do APK (cleartext off, deep links, storage)

## F5 — Produção
- [ ] F5-01 `devops-infra` Provisionar VM prod, Docker, Caddy com domínio e TLS
- [ ] F5-02 `postgres-db` Schema prod, papéis, backup/restore testado (backup.sh, restore.sh e runbooks prontos: VL-0044; falta deploy.sh e o agendamento com cópia fora da VM)
- [ ] F5-03 `devops-infra` Deploy por tag + rollback testado (`deploy.sh`, `rollback.sh`)
- [ ] F5-06 `devops-infra` + `backend-api` Pré-produção de autenticação/LGPD (VL-0030): confirmar que o Caddy vê o IP real do cliente (M3; `trusted_proxies` se houver CDN), rota de exclusão de conta, política de privacidade (e-mail, fuso, IP em logs, retenção), decisão sobre menores de 12 anos (LGPD art. 14), job de limpeza de sessões, `SESSION_SECRET` com rotação (`SESSION_SECRET_PREVIOUS`), hardening do container (read_only, cap_drop, no-new-privileges)
- [ ] F5-04 `security-reviewer` Revisão pré-produção (OWASP, LGPD, rate limit, headers)
- [ ] F5-05 `devops-infra` Observabilidade mínima: logs, healthchecks, alerta de indisponibilidade

## Decisões abertas
| # | Pergunta | Responsável | Padrão assumido até decidir |
|---|---|---|---|
| D1 | Modo convidado com sync posterior ou login obrigatório? | você + `backend-api` | Convidado com progresso local; login opcional. **Fechada 2026-11-15:** convidado com sync posterior, login opcional (ADR-0002) |
| D2 | Sistema de "vidas" estilo Duolingo? | você + `pedagogy-content` | **Sem vidas** no MVP (erro não pune, iniciante desiste fácil) |
| D3 | Domínio e registry de imagens (GHCR, privado local?) | `devops-infra` | Registry privado simples na VM dev |
| D4 | Flyway Community cobre o necessário para Oracle 19c? | `oracle-db` | **Fechada 2026-11-15:** sim, Flyway Community 13.12.2 (VL-0008, VL-0010) |
| D5 | Servidor MCP do Gemini a adotar | `gemini-architect` | Ver `.claude/agents/gemini-architect.md` |
| D6 | Monetização futura (assinatura, conteúdo extra)? | você | Fora do escopo do MVP |

## Bloqueios
_Nenhum._

## Notas de sessão
- **Retomar amanhã (2026-12-13):** (1) próxima tarefa de código: F1-26.6f (agendador de `AccountDeletionExecutor.runDue()` e `bo_purge_expired_logs`; CLI `reapply-deletions`/`reset-totp`/`verify-audit`); depois F1-26.7, F1-26.8, F1-26.9, F1-26.10; decidir se vale migração de idempotência durável das ações do admin (hoje em memória); (2) usuário: ouvir `/dev/audio` grupo Baixo (`bassRound`/`bassWarm`/`bassPhone`) e escolher; repetir captura do afinador no celular (6ª e 1ª); revisar U0 e F1-09; (3) pendências: dev DB só até V017 (aplicar V018/V019 com `run --rm migrate`; backup antes em prod); `docs/exercicios/` segue não rastreado e fora dos commits; possível flake em `plugin.test.ts` (login bem-sucedido) sob carga.
- **Ambiente:** stack dev no ar (`HTTP_PORT=8088 HTTPS_PORT=8443 docker compose -f compose.yaml -f compose.dev.yaml up -d`); web em `http://192.168.20.234:5173`, galeria em `/dev/acordes`. Portas 80/443 e os containers `arasuper-app` e `proxy-nginx` são do usuário: não tocar. Node local 20 (projeto exige 24: CI e Docker usam 24). pnpm em `~/.local/bin`.
- **Segredos:** `.env` e `.mcp.json` são do usuário e ficam fora do git; nunca ler nem imprimir valores. Testar o CI sempre com o `.env.example`.
- **Repositório:** `git@github.com:feliperaac/cifrAI.git` (público), branch `main`. Todo push de código dispara o CI e publica imagens no GHCR; commits só de `*.md` e `docs/**` não disparam.
- **Em andamento (aguarda o usuário):** F1-09 (trilha, perfil, meta e streak em 360, 768 e 1280 px). Próxima: F1-03, F1-15, F1-12 (E2E) ou F2 (conteúdo real: começa pela F2-00, carregador de conteúdo; só depois remover `dev-units` do `compose.dev.yaml`). Próximo VL: 0070. **Pendências de amanhã (ADR-0006, VL-0049):** conferir o botão no celular; SW + AudioWorklet + afinador sob a CSP na imagem de produção via HTTPS; decidir os achados da revisão de segurança (exclusão de conta, `birth_date`, consentimento versionado, `maxTokenAge`, sessão anterior, EMAIL_TAKEN neutro); Cloudflare Access; provisionar VM de produção + destino do backup + chave `age`; `test-deploy.sh` no CI; remover linhas `ORACLE_*` do `.env`; fechar F1-24/F1-11 no navegador.
- **Aguardam o usuário:** decisões de F1-01 (teto de XP 100, categorias de lição, XP por exercício, mínimo de exercícios), valores de XP de repetição (20%) e teto diário (500) propostos no ADR-0002, preferência de dedilhado (G 2-1-3 ou 3-2-4; A 1-2-3), se entra acorde com pestana (F/Bm).
- **Ferramentas:** `gh` 2.105 instalado e logado como `feliperaac` (issues no GitHub, rótulos de triagem criados; `docs/agents/*` e seção "Agent skills" no CLAUDE.md). Extensão do Chrome serve para conferir telas (a janela não redimensiona; usar DevTools do usuário para 360/768). Agentes não devem tocar no `.env`; `pnpm validate --stack` derruba a stack dev ao final (subir de novo: comando acima).
- **Decisões do usuário nesta fase:** logo variante C; direção visual A "Cedro e Cobre"; web responsiva em um só código (ADR-0003); base pedagógica Carlevaro e Tárrega + pizzicato; `flyway clean` em dev autorizado uma vez (verificação do zero feita, VL-0029).
- **Próximas (ordem):** F1-09 (aguarda o usuário), F1-12 (E2E Playwright, mobile 360×640 e desktop 1280×800, ADR-0003), F1-03 (Fretboard), F1-15 (quizzes de identificar acorde, só com go-ahead), depois F2 (conteúdo real; remover `dev-units` do `compose.dev.yaml`), F3 (áudio), F4 (APK), F5 (produção, F5-06 LGPD/auth). Pendências de UX: aviso quando o sync rejeita evento de vez; plural "1 registros" na tela de outra conta.
- **Skill lean-agentic-project aplicada (VL-0053):** comandos `/start`, `/handoff`, `/validate`, `/review`; permissões em `.claude/settings.json`; regras de git e contexto na seção 12 do `CLAUDE.md`; `docs/postgres.md` e `docs/infra-docker.md` saíram do CLAUDE.md. Primeira sessão com ela: conferir se `/start` aparece e se o `ask` de commit/push funciona.
- **Memórias do projeto** em `~/.claude/projects/-home-felipe-projetos-pessoal-cifrai/memory/` (fuso Rio Branco, CI, stack no ar, referência Duolingo, direção de design).
