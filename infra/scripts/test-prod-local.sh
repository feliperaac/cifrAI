#!/usr/bin/env bash
# Prova do modo PROD REAL (compose.yaml + compose.prod.yaml + infra/compose.local-build.yaml) num projeto ISOLADO:
# projeto cifrai-prodtest, sub-rede 172.31.246.0/24, portas altas aleatorias so em 127.0.0.1, segredos aleatorios,
# down -v e remocao das imagens de teste ao final. Nunca le o .env nem toca no stack real nem em 80/443/8088/8443.
# Uso: infra/scripts/test-prod-local.sh        (SKIP_BUILD=1 reutiliza as imagens ja construidas com a tag de teste)
set -euo pipefail
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"

PROJ=cifrai-prodtest
export IMAGE_TAG="${PRODTEST_TAG:-prodtest-$(openssl rand -hex 3)}"
porta() { local p; for _ in $(seq 1 50); do p=$((20000 + RANDOM % 20000)); case "$p" in 8088 | 8443) continue ;; esac; ss -ltn "sport = :$p" | grep -q LISTEN || { echo "$p"; return; }; done; return 1; }
export HTTP_PORT="$(porta)" HTTPS_PORT="$(porta)"
export POSTGRES_PASSWORD="$(openssl rand -hex 16)" PG_MIG_PASSWORD="$(openssl rand -hex 16)" PG_APP_PASSWORD="$(openssl rand -hex 16)"
export PG_SCHEDULER_PASSWORD="$(openssl rand -hex 16)" SESSION_SECRET="$(openssl rand -hex 32)" DELETION_HMAC_KEY="$(openssl rand -base64 32)"
# Lista como no servidor real (SITE_ADDRESS e uma lista do Caddy): regressao do smoke do cutover que falhou por isso.
export SITE_ADDRESS="localhost, 192.168.20.234, cifrai.feliperalab.com" DEFAULT_SNI=192.168.20.234 TRUSTED_EDGE_PROXIES=192.168.20.203/32 TRUST_PROXY=172.31.246.10 INIT_ENV=production
C=(docker compose -p "$PROJ" -f compose.yaml -f compose.prod.yaml -f infra/compose.local-build.yaml -f infra/compose.prodtest.yaml)
export CIFRAI_COMPOSE="${C[*]}"
FALHAS=0
ok() { echo "PASS  $*"; }
falha() { echo "FAIL  $*"; FALHAS=$((FALHAS + 1)); }
limpar() {
  "${C[@]}" --profile migrate down -v --remove-orphans >/dev/null 2>&1 && echo "projeto $PROJ removido (down -v)" || echo "AVISO: falha ao remover $PROJ"
  docker volume rm "${PROJ}_caddy_data" "${PROJ}_caddy_config" >/dev/null 2>&1 || true
  docker rmi "cifrai-api:$IMAGE_TAG" "cifrai-web:$IMAGE_TAG" >/dev/null 2>&1 || true
}
trap limpar EXIT
cur() { curl -sk --max-time 10 --resolve "localhost:$HTTPS_PORT:127.0.0.1" "$@"; }
code() { cur -o /dev/null -w '%{http_code}' "https://localhost:$HTTPS_PORT$1" || true; }
cid() { "${C[@]}" ps -q "$1"; }
insp() { docker inspect -f "$2" "$(cid "$1")"; }

echo "==> 1. build local (tag $IMAGE_TAG), portas $HTTP_PORT/$HTTPS_PORT"
[ "${SKIP_BUILD:-0}" = 1 ] || "${C[@]}" build api web >/dev/null
docker image inspect "cifrai-api:$IMAGE_TAG" "cifrai-web:$IMAGE_TAG" >/dev/null && ok "imagens cifrai-{api,web}:$IMAGE_TAG presentes"

# Volumes do Caddy pre-criados como no servidor real (reaproveitados do dev): raiz do volume root 755, /data/caddy root 1777.
for v in caddy_data caddy_config; do docker volume create --label "com.docker.compose.project=$PROJ" --label "com.docker.compose.volume=$v" "${PROJ}_$v" >/dev/null; done
docker run --rm -v "${PROJ}_caddy_data:/d" -v "${PROJ}_caddy_config:/c" alpine:3 sh -c 'mkdir -m1777 /d/caddy /c/caddy' && ok "volumes do Caddy pre-criados como root (1777)"

echo "==> 2. postgres, papeis, migrate, up"
"${C[@]}" up -d --wait --wait-timeout 120 postgres >/dev/null && ok "postgres healthy"
infra/scripts/add-backoffice-scheduler-role.sh >/dev/null && ok "papel cifrai_scheduler criado"
infra/scripts/harden-postgres.sh >/dev/null && ok "harden-postgres"
"${C[@]}" --profile migrate run --rm migrate migrate 2>&1 | grep -E 'Successfully applied|up to date' | sed 's/^/    /' || true
"${C[@]}" up -d --remove-orphans --wait --wait-timeout 180 >/dev/null && ok "up -d --wait: tudo healthy" || falha "up --wait"
"${C[@]}" ps --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'

echo "==> 3. endpoints pelo proxy"
[ "$(code /)" = 200 ] && ok "/ 200" || falha "/"
[ "$(code /api/health)" = 200 ] && ok "/api/health 200" || falha "/api/health"
[ "$(code /api/ready)" = 200 ] && ok "/api/ready 200 (banco acessivel como cifrai_app)" || falha "/api/ready"
for p in /src/main.tsx /node_modules/.vite/deps/react.js /@vite/client /@react-refresh /src/App.tsx /assets/nao-existe.js /admin-api/x; do
  [ "$(code "$p")" = 404 ] && ok "$p 404" || falha "$p = $(code "$p")"
done
[ "$(code /licoes/u01.l01)" = 200 ] && ok "rota SPA com ponto (/licoes/u01.l01) cai no index (200)" || falha "fallback SPA"
cur "https://localhost:$HTTPS_PORT/" | grep -q '/src/main.tsx' && falha "HTML referencia /src/main.tsx (dev)" || ok "HTML sem /src/main.tsx (bundle compilado)"
H="$(cur -D - -o /dev/null "https://localhost:$HTTPS_PORT/" | tr -d '\r' | tr 'A-Z' 'a-z')"
grep -q '^content-security-policy: default-src' <<<"$H" && ok "CSP presente em /" || falha "CSP ausente"
grep -q "script-src 'self' https://accounts.google.com" <<<"$H" && ! grep -q "unsafe-eval\|script-src[^;]*unsafe-inline" <<<"$H" && ok "CSP: script-src estrito (sem unsafe-eval/inline)" || falha "CSP script-src"
grep -q '^strict-transport-security: max-age=31536000' <<<"$H" && ok "HSTS" || falha "HSTS"
grep -q '^cache-control: no-cache' <<<"$H" && ok "index.html no-cache" || falha "index no-cache"
HA="$(cur -D - -o /dev/null "https://localhost:$HTTPS_PORT/api/health" | tr -d '\r' | tr 'A-Z' 'a-z')"
grep -q '^strict-transport-security' <<<"$HA" && grep -q '^x-content-type-options: nosniff' <<<"$HA" && ok "/api com HSTS e nosniff" || falha "cabecalhos /api"

echo "==> 3b. smoke() REAL do cutover-8088.sh com SITE_ADDRESS em lista"
HSP="$HTTPS_PORT"; env_val() { echo "$SITE_ADDRESS"; }
eval "$(sed -n '/^smoke()/,/^}/p' infra/scripts/cutover-8088.sh)"
smoke && ok "smoke() do cutover com SITE_ADDRESS='$SITE_ADDRESS'" || falha "smoke() do cutover"

echo "==> 4. superficie de rede"
PUB="$(docker ps --filter "label=com.docker.compose.project=$PROJ" --format '{{.Names}} {{.Ports}}' | grep -- '->' || true)"
[ "$(wc -l <<<"$PUB")" = 1 ] && grep -q 'proxy' <<<"$PUB" && ok "so o proxy publica porta: $(awk '{$1="";print}' <<<"$PUB" | sed 's/^ //')" || { echo "$PUB"; falha "portas publicadas alem do proxy"; }
for s in api web postgres; do [ "$(insp $s '{{len .NetworkSettings.Ports}}')" = 0 ] || [ -z "$(insp $s '{{range $k,$v := .NetworkSettings.Ports}}{{if $v}}{{$k}}{{end}}{{end}}')" ] && ok "$s sem porta no host" || falha "$s publica porta"; done
for p in 3000 5173 5432; do (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null && echo "INFO  127.0.0.1:$p aceita conexao (stack dev real do servidor, nao deste projeto)" || true; done
APIIP="$(insp api '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')"
echo "INFO  api so na rede interna $APIIP (bridge do Docker; sem porta publicada)"

echo "==> 5. hardening dos containers"
for s in api web proxy postgres; do
  RO="$(insp $s '{{.HostConfig.ReadonlyRootfs}}')"; PIDS="$(insp $s '{{.HostConfig.PidsLimit}}')"; MEM="$(insp $s '{{.HostConfig.Memory}}')"
  SO="$(insp $s '{{.HostConfig.SecurityOpt}}')"; CD="$(insp $s '{{.HostConfig.CapDrop}}')"
  [ "$RO" = true ] && [ "$PIDS" -gt 0 ] && [ "$MEM" -gt 0 ] && grep -q 'no-new-privileges' <<<"$SO" && grep -q ALL <<<"$CD" && ok "$s: read_only, pids=$PIDS, mem=$((MEM / 1048576))m, no-new-privileges, cap_drop ALL" || falha "$s: ro=$RO pids=$PIDS mem=$MEM sec=$SO capdrop=$CD"
done
for s in api web proxy; do
  U="$("${C[@]}" exec -T $s id -u)"; [ "$U" != 0 ] && ok "$s roda como uid $U (nao-root)" || falha "$s roda como root"
done
[ "$(insp api '{{.Config.Cmd}}')" = "[node dist/server.js]" ] && ok "api: node dist/server.js" || falha "cmd da api: $(insp api '{{.Config.Cmd}}')"
insp api '{{range .Config.Env}}{{println .}}{{end}}' | grep -qx 'NODE_ENV=production' && ok "api NODE_ENV=production" || falha "NODE_ENV"
"${C[@]}" exec -T api sh -c 'ls /repo 2>/dev/null; ls /app/src 2>/dev/null; which tsx' | grep -q . && falha "api com codigo-fonte/tsx" || ok "api sem /repo, sem src, sem tsx"
"${C[@]}" exec -T web sh -c 'test -e /srv/src && exit 1; test -e /srv/index.html' && ok "web: /srv so com dist (sem src)" || falha "web /srv"
W="$("${C[@]}" exec -T api sh -c 'touch /app/dist/x 2>&1' || true)"; grep -qi 'read-only' <<<"$W" && ok "api: escrita fora do tmpfs recusada" || falha "api gravavel"
"${C[@]}" logs api 2>&1 | grep -q '"level":"fatal"\|ConfigError' && falha "api com erro fatal nos logs" || ok "api sem erro fatal nos logs"
echo "    imagens: $("${C[@]}" ps --format '{{.Service}}={{.Image}}' api web | sort | tr '\n' ' ')"

echo "==> 6. controles do Caddy (test-caddy-hardening.sh, Caddyfile real)"
if infra/scripts/test-caddy-hardening.sh >"/home/felipe/.claude/jobs/d984569a/tmp/caddy.log" 2>&1; then ok "test-caddy-hardening.sh ($(grep -c '^OK' /home/felipe/.claude/jobs/d984569a/tmp/caddy.log) OK)"; else tail -15 /home/felipe/.claude/jobs/d984569a/tmp/caddy.log; falha "test-caddy-hardening.sh"; fi

echo
[ "$FALHAS" -eq 0 ] && echo "RESULTADO: tudo PASS" || { echo "RESULTADO: $FALHAS falha(s)"; exit 1; }
