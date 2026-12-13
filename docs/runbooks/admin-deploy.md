# Runbook: deploy, Cloudflare Access, segredos e restore do admin (ADR-0007, F1-26.7)

Complementa `admin-bootstrap.md` (criar admin, CLI) e `deploy.md`. O admin é o plugin `/admin-api` da mesma API, mais a SPA em `/admin/`, num **host próprio** (`ADMIN_HOST`).

> **NÃO VERIFICADO:** Cloudflare Access real, HTTPS público e cookie `__Host-` em navegador real. Validado só: `caddy validate`, `docker compose config` e teste local do Caddy (403 sem Access, 404 no host do app, 308 `/admin`).

## 1. Topologia
- Host do app (`SITE_ADDRESS`): `/admin*` e `/admin-api*` respondem **404** (nem chegam ao web/API).
- Host do admin (`ADMIN_HOST` = hostname de `ADMIN_ORIGIN`): `/admin-api/*` -> API (`Cache-Control: no-store`); `/admin/*` -> web (fallback SPA do admin); `/` -> 308 `/admin/`; o resto 404. Assets em lista fechada (F1-26.9 M3): só `/assets/(admin|react|styles|dateTime)-*.(js|css)` e `/fonts/*.woff2`; qualquer outro `/assets/*` dá 404, nunca o `index.html` do app (o `Caddyfile.web` também não faz fallback SPA em `/assets` e `/fonts`). Se o Vite criar novo chunk compartilhado com o admin, acrescente o prefixo em `infra/caddy/Caddyfile` (`@adminassets`); o sintoma é o admin em branco com 404 no console. As fontes são públicas e liberadas com segurança (CSP `font-src 'self'`). A API ainda confere `Host == ADMIN_ORIGIN` e `Origin` nos POST.
- Cabeçalhos no host do admin: CSP restritiva (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; frame-ancestors 'none'`, sem terceiros nem inline; a CSP do app é removida no proxy), HSTS, `nosniff`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`, COOP/CORP `same-origin`. **Aviso ao frontend (F1-26.8):** o admin não pode usar `style=""` nem script inline; se precisar, relaxar `style-src-attr` aqui, conscientemente.
- Service worker: `globIgnores` (`admin/**`, `assets/admin*`) e `navigateFallbackDenylist` (`/admin`, `/admin-api`, `/api`). A 2ª entrada do Vite deve gerar `dist/admin/index.html` e nomear seus chunks com prefixo `admin` (convenção que o `globIgnores` assume).
- Dev: `ADMIN_HOST` padrão `admin.localhost`, `ADMIN_ORIGIN=https://admin.localhost` (certificado interno do Caddy; confiar na CA). Sem Access; `ADMIN_REQUIRE_ACCESS` vazio.

## 2. Cloudflare Access (prod, obrigatório)
1. Zero Trust > Access > Applications > Self-hosted: domínio = hostname de `ADMIN_HOST`, **sem** caminho (cobre `/admin` e `/admin-api`). Sessão curta (ex.: 8 h).
2. Política **Allow** só para os e-mails dos admins (ou grupo), com método forte (IdP com MFA). Nada de `Everyone`/bypass. Sem política de serviço (service token) para o admin.
3. Copie o **Application Audit (AUD) tag** da aplicação (Overview) para `CF_ACCESS_AUD` e o domínio do time (`<time>.cloudflareaccess.com`, sem `https://`) para `CF_ACCESS_TEAM_DOMAIN`. Sem os dois, a API **recusa subir** com `ADMIN_ENABLED=1` em produção.
4. O túnel/origem do hostname do admin aponta para o mesmo Caddy do app (o Caddy distingue por SNI/Host). Não exponha o Caddy direto sem o Access na frente.
5. Camadas: (a) Cloudflare barra quem não passa na política; (b) o Caddy (`ADMIN_REQUIRE_ACCESS=1`, fixado em `compose.prod.yaml`) responde 403 sem `Cf-Access-Jwt-Assertion`; (c) a API valida o JWT (assinatura via `/cdn-cgi/access/certs`, emissor, `aud`, `exp`) em toda rota `/admin-api` e responde 403 `ACCESS_DENIED`. O Caddy **não** valida o JWT: só a presença. Quem alcançar o Caddy sem passar pela Cloudflare ainda é barrado pela API.
6. Rotação do AUD (recriar a aplicação): atualizar `CF_ACCESS_AUD` e reiniciar a API; entre uma coisa e outra o admin dá 403.

## 3. Ordem de deploy (primeira ativação)
1. Backup (o `deploy.sh prod` já faz) e `docker compose ... config` sem erro com o `.env` de prod.
2. `.env` (chmod 600): `ADMIN_ENABLED=1`, `ADMIN_ORIGIN=https://<ADMIN_HOST>`, `ADMIN_HOST`, `ADMIN_SESSION_SECRET`, `ADMIN_TOTP_KEY`, `DELETION_HMAC_KEY`, `DELETION_HMAC_KEY_VERSION`, `PG_BACKOFFICE_PASSWORD`, `PG_SCHEDULER_PASSWORD`, `CF_ACCESS_*`; opcional `SCHEDULER_ENABLED=1` (uma réplica). Geradores em `.env.example`. **Não** definir `ADMIN_DEV_INSECURE_COOKIE`.
3. Papéis `cifrai_backoffice`, `cifrai_backoffice_ops` e `cifrai_scheduler` e migrações V012+ (`papel-backoffice.md`; `deploy.sh` roda o `migrate`). Ordem com V021/V022: criar ops e scheduler ANTES do `migrate` (`infra/scripts/add-backoffice-ops-role.sh`, `add-backoffice-scheduler-role.sh`) ou rodar os dois logo depois de migrar (concedem por nome); backup antes de migrar; `PG_BACKOFFICE_OPS_PASSWORD` fica só no shell da VM, nunca no `.env` do `api`. Com `ADMIN_ENABLED` vazio o compose já omite `ADMIN_SESSION_SECRET`/`ADMIN_TOTP_KEY` do `api`.
   **Exclusão de conta (A1), mesmo sem admin:** em produção o agendador liga sozinho (`SCHEDULER_ENABLED` vazio) e exige `PG_SCHEDULER_PASSWORD` (papel `cifrai_scheduler`, N1; a senha do `cifrai_backoffice` só entra no `api` com `ADMIN_ENABLED`), `DELETION_HMAC_KEY` e `DELETION_HMAC_KEY_VERSION` no `.env`; sem eles a API não sobe. Desligar só com `SCHEDULER_ENABLED=0` + `DELETION_EXECUTOR_EXTERNAL=1`.
4. Política Cloudflare Access criada **antes** de abrir o DNS/túnel do hostname do admin.
5. `infra/scripts/deploy.sh prod git-<sha>`; smoke: `https://<app>/admin/` = 404; `https://<admin>/admin-api/health` direto no Caddy sem cabeçalho = 403; pelo Access, 200.
6. Criar o 1º admin (`admin-bootstrap.md`), `verify-audit`, login com TOTP.
Rollback: `rollback.sh prod` (migrações compatíveis). Desligar o admin sem reverter: `ADMIN_ENABLED=` vazio e `up -d api` (rotas e pool somem).

## 4. Rotação de segredos
| Segredo | Efeito e procedimento |
|---|---|
| `ADMIN_SESSION_SECRET` | Troca derruba todas as sessões admin (novo login). Trocar no `.env`, `up -d api`. |
| `ADMIN_TOTP_KEY` | **Não rotacionar sem plano:** os TOTP cifrados deixam de abrir; recuperar com `reset-totp` por admin. |
| `DELETION_HMAC_KEY` | Nunca sobrescrever: subir `DELETION_HMAC_KEY_VERSION`, manter a antiga como `DELETION_HMAC_KEY_V<n>` (o `reapply-deletions` usa as versões do ledger). Perder a chave = não reaplicar exclusões após restore. Hoje o compose repassa só `DELETION_HMAC_KEY_V1`; para outras versões, acrescentar a variável ao `compose.yaml`. |
| `PG_BACKOFFICE_PASSWORD`, `PG_SCHEDULER_PASSWORD` | `troca-senha-papeis.md` (ou reexecutar `add-backoffice-scheduler-role.sh`), depois `.env` e reinício da API. |
| `CF_ACCESS_AUD` | Ver seção 2, item 6. |
Qualquer suspeita de vazamento do `.env`: rotacionar tudo acima, `reset-totp` de todos os admins, revisar a auditoria (`verify-audit`).

## 5. Backup e restore com verificação
Backup: `backup.sh` grava `cifrai-<UTC>.dump(.age)` e `cifrai-<UTC>.dump.audit-anchor` (`chain_seq`, `row_hash` do último elo; lido antes do dump). Envie ambos para fora da VM (`BACKUP_ANCHOR_FILE`); o `backup.sh` falha por padrão (sem depender de `INIT_ENV`) se não houver `BACKUP_UPLOAD_CMD` ou se ele não citar `BACKUP_ANCHOR_FILE` (exceção explícita: `BACKUP_REQUIRE_OFFSITE=0`). Prefira destino WORM/versionado (B6). Não rodar backup em prod fora da rotina sem necessidade.

Restore (após `restore.sh`, **antes** de a API voltar a atender e de reabrir o hostname do admin):
```
infra/scripts/verify-audit-anchor.sh backups/cifrai-<UTC>.dump.audit-anchor     # o elo da âncora existe e tem o mesmo hash
docker compose exec -it api node dist/cli/admin-ops.js verify-audit              # cadeia íntegra de ponta a ponta
docker compose exec -it api node dist/cli/admin-ops.js reapply-deletions         # reaplica exclusões do ledger restaurado
```
Âncora divergente = auditoria adulterada/truncada ou backup errado: não reabra o admin; investigue. `verify-audit` falhando = cadeia corrompida (imprime a primeira quebra). Limite: exclusões posteriores ao backup não estão no ledger restaurado (ver `admin-bootstrap.md`, seção 4).

## 6. Checklist
- [ ] Aplicação Access criada, política só com os admins, AUD e team domain no `.env`
- [ ] `.env` com chmod 600; nenhum segredo no git; `ADMIN_DEV_INSECURE_COOKIE` ausente
- [ ] `docker compose -f compose.yaml -f compose.prod.yaml config` ok; `deploy.sh` com backup e `migrate`
- [ ] App host: `/admin/` e `/admin-api/health` = 404; admin host sem Access = 403
- [ ] Login admin com TOTP; step-up funciona; `verify-audit` ok
- [ ] Backup com `.audit-anchor` enviado para fora da VM; restore testado (âncora + `verify-audit`)
- [ ] `security-reviewer` aprovou (F1-26.9)
