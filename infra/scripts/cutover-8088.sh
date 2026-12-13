#!/usr/bin/env bash
# Cutover do stack DEV (Vite + tsx watch) para o modo PROD REAL no servidor unico, mantendo as portas 8088/8443 e o
# projeto compose `cifrai` (volumes pg_data/caddy_* preservados). Runbook: docs/runbooks/cutover-prod-8088.md.
# Uso: infra/scripts/cutover-8088.sh preflight   # sem indisponibilidade: valida .env, constroi imagens, testa config e senhas do banco
#      infra/scripts/cutover-8088.sh apply       # preflight + backup + troca (indisponibilidade de ~1 min); reverte sozinho se falhar
#      infra/scripts/cutover-8088.sh rollback    # volta ao stack dev (compose.dev.yaml) com as imagens de antes
# Sobrescritas (usadas pelo ensaio isolado infra/scripts/test-cutover.sh): CUTOVER_PROJECT, CUTOVER_EXTRA_COMPOSE (arquivos, separados
# por espaco), CUTOVER_ENV_FILE, CUTOVER_HTTP_PORT/CUTOVER_HTTPS_PORT (esperadas; padrao 8088/8443), CUTOVER_BACKUP_DIR, CUTOVER_STATE_DIR.
# Nunca imprime o conteudo do .env: so NOMES das variaveis ausentes. Nao toca em 80/443 (arasuper-app, proxy-nginx).
set -euo pipefail
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"
die() { echo "ERRO: $*" >&2; exit 1; }
info() { echo "==> $*"; }

PROJ="${CUTOVER_PROJECT:-cifrai}"
ENV_FILE="${CUTOVER_ENV_FILE:-$RAIZ/.env}"
HP="${CUTOVER_HTTP_PORT:-8088}"
HSP="${CUTOVER_HTTPS_PORT:-8443}"
BACKUP_DIR="${CUTOVER_BACKUP_DIR:-$RAIZ/backups}"
STATE_DIR="${CUTOVER_STATE_DIR:-$HOME/.local/state/cifrai}"
STATE="$STATE_DIR/cutover-$PROJ.state"
EXTRA=()
for f in ${CUTOVER_EXTRA_COMPOSE:-}; do EXTRA+=(-f "$f"); done
BASE=(docker compose -p "$PROJ")
[ ! -f "$ENV_FILE" ] || BASE+=(--env-file "$ENV_FILE")
DEV=("${BASE[@]}" -f compose.yaml -f compose.dev.yaml "${EXTRA[@]}")
PROD=("${BASE[@]}" -f compose.yaml -f compose.prod.yaml -f infra/compose.local-build.yaml "${EXTRA[@]}")
REQUIRED=(POSTGRES_PASSWORD PG_MIG_PASSWORD PG_APP_PASSWORD SESSION_SECRET PG_SCHEDULER_PASSWORD DELETION_HMAC_KEY)

env_val() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 | sed "s/^['\"]//; s/['\"]\$//"; }

calc_tag() {
  local sha dirty
  sha="$(git rev-parse --short=12 HEAD)"
  dirty="$(git status --porcelain --untracked-files=normal -- apps packages db infra compose.yaml compose.prod.yaml compose.dev.yaml .dockerignore pnpm-lock.yaml package.json | head -5)"
  if [ -n "$dirty" ]; then
    [ "${ALLOW_DIRTY:-0}" = 1 ] || die "arvore de trabalho com mudancas nao commitadas (a imagem 'git-$sha' nao corresponderia ao commit):
$dirty
Faca commit antes (a tag e o SHA) ou use ALLOW_DIRTY=1 (tag git-$sha-dirty)."
    echo "git-$sha-dirty"
  else
    echo "git-$sha"
  fi
}

preflight() {
  TAG="$(calc_tag)"
  export IMAGE_TAG="$TAG"
  info "preflight (projeto $PROJ, tag $TAG): nada e derrubado nesta etapa"
  [ -f "$ENV_FILE" ] || die "$ENV_FILE nao existe"
  local modo; modo="$(stat -c %a "$ENV_FILE")"
  [ "$modo" = 600 ] || [ "$modo" = 400 ] || die "$ENV_FILE com permissao $modo; use chmod 600"
  local faltam=() v
  for v in "${REQUIRED[@]}"; do grep -qE "^$v=.+" "$ENV_FILE" || faltam+=("$v"); done
  [ "${#faltam[@]}" -eq 0 ] || die "variaveis ausentes/vazias no .env (so os nomes): ${faltam[*]}. Nada foi alterado."
  [ "$(env_val HTTP_PORT)" = "$HP" ] && [ "$(env_val HTTPS_PORT)" = "$HSP" ] || die "HTTP_PORT/HTTPS_PORT no .env devem ser $HP/$HSP (portas do stack atual); 80/443 sao de outros servicos"
  info "variaveis obrigatorias presentes; portas $HP/$HSP"
  "${PROD[@]}" config -q || die "compose invalido (variavel obrigatoria faltando?)"
  local pub; pub="$("${PROD[@]}" config | sed -n 's/^ *published: "\{0,1\}\([0-9]*\)"\{0,1\}$/\1/p' | sort | tr '\n' ' ')"
  [ "$pub" = "$HP $HSP " ] || [ "$pub" = "$HSP $HP " ] || die "o compose prod publicaria portas inesperadas: $pub (esperado: so $HP e $HSP)"
  info "compose prod publica somente: $pub"
  info "build das imagens cifrai-api/web:$TAG (a API e o web atuais seguem no ar)"
  "${PROD[@]}" build api web >/dev/null || die "build falhou"
  # A API recusa subir com .env incompleto/placeholder (ConfigError cita so nomes). PG_HOST invalido: nao toca no banco; 8 s e o suficiente.
  info "validando a configuracao da API com o .env real (sem tocar no banco)"
  local out rc=0
  out="$("${PROD[@]}" run --rm --no-deps -T -e PG_HOST=config-check.invalid api timeout 8 node dist/server.js 2>&1)" || rc=$?
  if grep -q '"level":"fatal"' <<<"$out"; then echo "$out" | grep '"level":"fatal"' | cut -c1-600 >&2; die "a API nova recusaria subir com este .env. Nada foi alterado."; fi
  info "configuracao da API valida (rc=$rc do timeout)"
  if [ -n "$("${DEV[@]}" ps -q postgres 2>/dev/null)" ]; then
    info "testando login do cifrai_app e cifrai_scheduler no banco atual"
    "${PROD[@]}" run --rm --no-deps -T api node -e '
const { Client } = require("pg");
(async () => {
  let bad = 0;
  for (const [user, pw] of [["cifrai_app", process.env.PG_PASSWORD], ["cifrai_scheduler", process.env.PG_SCHEDULER_PASSWORD]]) {
    const c = new Client({ host: "postgres", port: 5432, database: "cifrai", user, password: pw, connectionTimeoutMillis: 5000 });
    try { await c.connect(); await c.query("select 1"); console.log("  login " + user + ": ok"); }
    catch (e) { console.log("  login " + user + ": FALHOU (" + e.code + ")"); bad++; }
    finally { await c.end().catch(() => {}); }
  }
  process.exit(bad ? 1 : 0);
})();' || die "login de papel falhou. cifrai_scheduler ausente? rode infra/scripts/add-backoffice-scheduler-role.sh (docs/runbooks/papel-backoffice.md) e confira as senhas do .env. Nada foi alterado."
  else
    echo "AVISO: postgres do projeto $PROJ nao esta rodando; login dos papeis NAO verificado."
  fi
  info "preflight OK. Proximo: $0 apply"
}

smoke() {
  # SITE_ADDRESS pode ser uma LISTA do Caddy ("localhost, 192.168.20.234, app.dominio"): o smoke usa so a primeira entrada.
  local host; host="$(env_val SITE_ADDRESS)"; host="${host%%,*}"; host="${host//[[:space:]]/}"; host="${host:-localhost}"; host="${host#https://}"; host="${host%%[:/]*}"
  local c=(curl -sk --max-time 5 --resolve "$host:$HSP:127.0.0.1") u="https://$host:$HSP" fim=$((SECONDS + 90)) h code
  until [ "$("${c[@]}" -o /dev/null -w '%{http_code}' "$u/api/ready" || true)" = 200 ]; do
    [ "$SECONDS" -lt "$fim" ] || { echo "    smoke: /api/ready nao chegou a 200 em 90 s (host=$host)" >&2; return 1; }
    sleep 2
  done
  code="$("${c[@]}" -o /dev/null -w '%{http_code}' "$u/" || true)"
  [ "$code" = 200 ] || { echo "    smoke: / devolveu $code (esperado 200)" >&2; return 1; }
  code="$("${c[@]}" -o /dev/null -w '%{http_code}' "$u/src/main.tsx" || true)"
  [ "$code" = 404 ] || { echo "    smoke: /src/main.tsx devolveu $code (esperado 404)" >&2; return 1; }
  h="$("${c[@]}" -D - -o /dev/null "$u/" | tr -d '\r' | tr 'A-Z' 'a-z')"
  grep -q '^content-security-policy:' <<<"$h" || { echo "    smoke: sem cabecalho content-security-policy" >&2; return 1; }
  grep -q '^strict-transport-security:' <<<"$h" || { echo "    smoke: sem cabecalho strict-transport-security" >&2; return 1; }
  echo "    smoke ok: /api/ready 200, / 200, /src/main.tsx 404, CSP e HSTS presentes ($host:$HSP)"
}

rollback() {
  info "ROLLBACK para o stack dev (compose.dev.yaml)"
  local tag=local
  if [ -f "$STATE" ] && grep -q '^dev_images_tagged=1' "$STATE"; then tag=pre-cutover; fi
  if [ "$tag" = pre-cutover ]; then IMAGE_TAG=pre-cutover "${DEV[@]}" up -d --no-build --remove-orphans
  else IMAGE_TAG=local "${DEV[@]}" up -d --build --remove-orphans; fi
  "${DEV[@]}" ps
  echo "Rollback concluido. As migracoes aplicadas ficam (compativeis). Dados: backup em ${BACKUP_FILE:-$(sed -n 's/^backup=//p' "$STATE" 2>/dev/null)}"
}

apply() {
  preflight
  local t0 ts; ts="$(date -u +%Y%m%dT%H%M%SZ)"
  [ -n "$("${DEV[@]}" ps -q postgres)" ] || die "postgres do projeto $PROJ nao esta rodando: nada a migrar daqui (primeiro deploy: use infra/scripts/deploy.sh)"
  info "backup logico do banco (pg_dump -Fc) ANTES de mexer em qualquer container"
  ( umask 077; mkdir -p "$BACKUP_DIR" )
  chmod 700 "$BACKUP_DIR"
  BACKUP_FILE="$BACKUP_DIR/pre-cutover-$IMAGE_TAG-$ts.dump"
  ( umask 077; "${DEV[@]}" exec -T postgres pg_dump -U cifrai_admin -d cifrai -Fc >"$BACKUP_FILE" ) || { rm -f "$BACKUP_FILE"; die "pg_dump falhou; nada foi alterado"; }
  [ "$("${DEV[@]}" exec -T postgres pg_restore -l <"$BACKUP_FILE" | grep -c 'TABLE DATA')" -gt 0 ] || die "dump sem dados de tabela ($BACKUP_FILE); nada foi alterado"
  info "backup verificado (pg_restore -l): $BACKUP_FILE ($(du -h "$BACKUP_FILE" | cut -f1)); fica na VM, mode 600, NAO versionado"
  # Fixa as imagens dev atuais sob a tag pre-cutover: rollback sem rebuild.
  local s id tagged=1
  for s in api web; do
    id="$("${DEV[@]}" ps -q "$s")"
    if [ -n "$id" ]; then docker tag "$(docker inspect -f '{{.Image}}' "$id")" "cifrai-$s-dev:pre-cutover" || tagged=0; else tagged=0; fi
  done
  mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"
  printf 'tag=%s\nbackup=%s\ndev_images_tagged=%s\nstarted=%s\n' "$IMAGE_TAG" "$BACKUP_FILE" "$tagged" "$ts" >"$STATE"; chmod 600 "$STATE"
  t0=$SECONDS
  info "TROCA (indisponibilidade comeca): postgres (config prod) -> harden -> migrate -> api/web/proxy"
  export CIFRAI_COMPOSE="${PROD[*]}"
  if ! { "${PROD[@]}" up -d --wait --wait-timeout 120 postgres \
      && infra/scripts/harden-postgres.sh \
      && "${PROD[@]}" --profile migrate run --rm migrate migrate \
      && "${PROD[@]}" up -d --wait --wait-timeout 180 --remove-orphans; }; then
    echo "FALHA na troca; revertendo automaticamente" >&2; rollback; die "cutover falhou e foi revertido (downtime ate aqui: $((SECONDS - t0)) s)"
  fi
  "${PROD[@]}" ps
  if ! smoke; then
    echo "FALHA no smoke; ultimas linhas dos logs (sem segredos de ambiente) antes de reverter:" >&2
    "${PROD[@]}" logs --no-color --tail 25 proxy api 2>&1 | cut -c1-220 >&2 || true
    echo "FALHA no smoke; revertendo automaticamente" >&2; rollback; die "smoke falhou e o cutover foi revertido"; fi
  printf 'current=prod\n' >>"$STATE"
  info "CUTOVER CONCLUIDO em $((SECONDS - t0)) s de janela. Rollback: $0 rollback"
}

case "${1:-}" in
  preflight) preflight ;;
  apply) apply ;;
  rollback) rollback ;;
  *) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
