#!/usr/bin/env bash
# Prova os controles de borda do infra/caddy/Caddyfile num Caddy EFEMERO (rede propria, upstreams falsos, sem porta
# publicada). Nao toca no stack do projeto. Uso: infra/scripts/test-caddy-hardening.sh
# Cobre: cabecalhos (HSTS, nosniff, Referrer, Permissions, COOP, sem Via), 404 de /admin no host do app,
# 413 para corpo > 1 MB em /api, corte de cabecalho lento (slowloris) e 431 para cabecalho > 32 KB, TLS 1.1 recusado.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CADDY_IMAGE="caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d"
NODE_IMAGE="node:24.11.1-alpine3.22@sha256:2867d550cf9d8bb50059a0fff528741f11a84d985c732e60e19e8e75c7239c43"
ID="cifrai-hard-$$"
NET="$ID-net"
fail=0
ok() { echo "OK   $1"; }
ko() { echo "FAIL $1"; fail=1; }
cleanup() { docker rm -f "$ID-proxy" "$ID-api" "$ID-web" "$ID-cli" >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker network create --internal "$NET" >/dev/null
docker run -d --rm --name "$ID-web" --network "$NET" --network-alias web --user 1000:1000 \
  "$CADDY_IMAGE" caddy respond --listen ":8080" --body web >/dev/null
# api falsa que CONSOME o corpo inteiro antes de responder (como o Fastify), para o limite do Caddy aparecer.
docker run -d --rm --name "$ID-api" --network "$NET" --network-alias api --user node "$NODE_IMAGE" node -e \
  "require('http').createServer((q,r)=>{q.on('data',()=>{});q.on('end',()=>r.end('api'));}).listen(3000)" >/dev/null
docker run -d --rm --name "$ID-proxy" --network "$NET" --network-alias proxy --user 1000:1000 \
  --sysctl net.ipv4.ip_unprivileged_port_start=0 \
  -e SITE_ADDRESS=localhost -e TLS_MODE=internal -e XDG_DATA_HOME=/tmp -e XDG_CONFIG_HOME=/tmp \
  -v "${CADDYFILE:-$ROOT/infra/caddy/Caddyfile}:/etc/caddy/Caddyfile:ro" "$CADDY_IMAGE" >/dev/null
# Cliente na mesma rede (curl + openssl), resolvendo localhost -> proxy.
# O cliente instala curl/openssl pela bridge padrao e so depois entra na rede interna (o proxy segue sem saida).
docker run -d --rm --name "$ID-cli" --entrypoint sleep "$CADDY_IMAGE" 300 >/dev/null
docker exec "$ID-cli" apk add --no-cache -q curl openssl >/dev/null
docker network connect "$NET" "$ID-cli"
PIP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$ID-proxy")"
C() { docker exec "$ID-cli" curl -sk --resolve "localhost:443:$PIP" "$@"; }
for _ in $(seq 1 30); do C -o /dev/null https://localhost/ 2>/dev/null && break; sleep 0.5; done

H="$(C -D - -o /dev/null https://localhost/ | tr -d '\r' | tr 'A-Z' 'a-z')"
grep -q '^strict-transport-security: max-age=31536000' <<<"$H" && ok "HSTS" || ko "HSTS"
grep -q '^x-content-type-options: nosniff' <<<"$H" && ok "nosniff" || ko "nosniff"
grep -q '^referrer-policy: strict-origin-when-cross-origin' <<<"$H" && ok "Referrer-Policy" || ko "Referrer-Policy"
grep -q '^permissions-policy: microphone=(self)' <<<"$H" && ok "Permissions-Policy" || ko "Permissions-Policy"
grep -q '^cross-origin-opener-policy: same-origin-allow-popups' <<<"$H" && ok "COOP" || ko "COOP"
grep -q '^via:' <<<"$H" && ko "Via removido" || ok "Via removido"

[ "$(C -o /dev/null -w '%{http_code}' https://localhost/admin-api/me)" = 404 ] && ok "/admin-api 404 no host do app" || ko "/admin-api 404"
[ "$(C -o /dev/null -w '%{http_code}' https://localhost/api/x)" = 200 ] && ok "/api normal passa" || ko "/api normal"
code="$(docker exec "$ID-cli" sh -c "head -c 2000000 /dev/zero | curl -sk --resolve localhost:443:$PIP -o /dev/null -w '%{http_code}' -X POST --data-binary @- https://localhost/api/v1/progress/sync")"
[ "$code" = 413 ] && ok "corpo 2 MB em /api -> 413" || ko "corpo 2 MB em /api -> $code (esperado 413)"
big="$(head -c 40000 /dev/zero | tr '\0' a)"
code="$(C --http1.1 -o /dev/null -w '%{http_code}' -H "X-Big: $big" https://localhost/ || true)"
[ "$code" = 431 ] && ok "cabecalho 40 KB -> 431" || ko "cabecalho 40 KB -> $code (esperado 431)"

# Slowloris: abre TLS, manda meia linha de cabecalho e nunca termina; o Caddy deve fechar em ~10 s (read_header).
# O tempo e medido do lado do leitor (openssl), nao do produtor que segue dormindo.
dt="$(docker exec "$ID-cli" sh -c "t0=\$(date +%s); (printf 'GET / HTTP/1.1\r\nHost: localhost\r\nX-a: '; sleep 25) | (timeout 30 openssl s_client -quiet -connect $PIP:443 -servername localhost >/dev/null 2>&1; echo \$(( \$(date +%s) - t0 )) >/tmp/dt); cat /tmp/dt")"
[ "$dt" -lt 20 ] && ok "cabecalho lento cortado em ${dt}s (<20)" || ko "cabecalho lento durou ${dt}s"

# Saida capturada antes do grep: com pipefail, o grep -q fecharia o pipe e o SIGPIPE viraria falso negativo.
tls11="$(docker exec "$ID-cli" sh -c "echo | openssl s_client -connect $PIP:443 -servername localhost -tls1_1 2>&1" || true)"
if grep -qE 'Cipher is \(NONE\)|alert|no protocols' <<<"$tls11"; then
  ok "TLS 1.1 recusado"
else ko "TLS 1.1 aceito"; fi

[ "$fail" = 0 ] && echo "RESULTADO: OK" || { echo "RESULTADO: FALHA"; exit 1; }
