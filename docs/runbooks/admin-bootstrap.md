# Runbook: ligar o admin e criar o primeiro administrador (ADR-0007, F1-26.6)

O admin é um plugin `/admin-api` **da mesma API**, desligado por padrão. Sem `ADMIN_ENABLED=1` não existe rota, nem pool do `cifrai_backoffice`.

## 1. Pré-requisitos
- Migrações V012+ aplicadas e papel `cifrai_backoffice` criado (`docs/runbooks/papel-backoffice.md`).
- Segredos novos no `.env` (nunca no git; geradores no `.env.example`): `ADMIN_SESSION_SECRET` (≥ 32, diferente do `SESSION_SECRET`), `ADMIN_TOTP_KEY` (base64 de 32 bytes), `DELETION_HMAC_KEY` (base64, ≥ 32 bytes) e `DELETION_HMAC_KEY_VERSION`, `PG_BACKOFFICE_PASSWORD`, `ADMIN_ORIGIN` (https, origem exata).
- **Produção:** `CF_ACCESS_TEAM_DOMAIN` e `CF_ACCESS_AUD` são obrigatórios (a API recusa subir sem eles). A API valida o `Cf-Access-Jwt-Assertion` em toda rota `/admin-api`. Rota/cabeçalhos no Caddy e `globIgnores` do SW: F1-26.7.
- **Dev sem HTTPS** (http://localhost): `ADMIN_DEV_INSECURE_COOKIE=1` troca o cookie `__Host-cifrai_adm` (Secure) por `cifrai_adm_dev`; a API recusa a flag com `NODE_ENV=production`.
- `ADMIN_TOTP_KEY` perdida invalida todos os TOTP (recuperação: `reset-totp` pelo CLI, fatia B).

## 2. Criar o primeiro admin (shell na VM)
```
docker compose exec -it api node dist/cli/admin-bootstrap.js --email voce@exemplo.com   # prod (imagem com dist)
docker compose -f compose.yaml -f compose.dev.yaml exec -it api pnpm admin:bootstrap --email voce@exemplo.com   # dev
```
Terminal interativo obrigatório (sem `-T`). O CLI: lê a senha (≥ 14 caracteres) **sem eco**, duas vezes (nunca por argumento nem env) → mostra a chave TOTP/`otpauth://` → exige um código válido do app → só então cria e ativa a conta (segredo TOTP cifrado com `ADMIN_TOTP_KEY`) → imprime **uma vez** os 10 códigos de recuperação. Nada disso vai para log. Guarde os códigos fora do servidor.

## 3. Verificar
`GET /admin-api/health` (200) e login em `POST /admin-api/auth/login` com `{email, password, code}` (`code` = TOTP de 6 dígitos ou código de recuperação; uso único). O step-up (`POST /admin-api/auth/stepup`) exige um TOTP **novo** (o passo usado no login não serve: anti-replay).

## Limites conhecidos
- E-mail e papel do admin da sessão ficam em memória do processo (o banco não tem função de leitura por `admin_id`): reiniciar a API derruba as sessões admin (novo login).
- Rate limit e bloqueio por conta em memória (réplica única).
