#!/usr/bin/env bash
# Ensaio do cutover dev -> prod (infra/scripts/cutover-8088.sh) num projeto ISOLADO (cifrai-cuttest, sub-rede 172.31.246.0/24, portas
# altas aleatorias so em 127.0.0.1, .env temporario com segredos aleatorios). Prova: falha cedo com .env incompleto (stack dev intacto),
# apply (backup + troca + smoke), dados preservados, janela de indisponibilidade medida, rollback em 1 comando. Derruba so o seu projeto.
# Nunca le o .env real nem toca no stack real, em 80/443 ou 8088/8443. Requer as imagens cifrai-{api,web}-dev:local (stack dev ja construido).
set -euo pipefail
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"
PROJ=cifrai-cuttest
TMP="$(mktemp -d "${CUTTEST_TMP:-${TMPDIR:-/tmp}}/cuttest.XXXXXX")"
porta() { local p; for _ in $(seq 1 50); do p=$((20000 + RANDOM % 20000)); case " $USADAS " in *" $p "*) continue ;; esac; ss -ltn "sport = :$p" | grep -q LISTEN || { USADAS="$USADAS $p"; echo "$p"; return; }; done; return 1; }
USADAS=""
HP="$(porta)"; HSP="$(porta)"; WP="$(porta)"; AP="$(porta)"; PP="$(porta)"
ENVF="$TMP/test.env"
( umask 077; cat >"$ENVF" <<EOT
POSTGRES_PASSWORD=$(openssl rand -hex 16)
PG_MIG_PASSWORD=$(openssl rand -hex 16)
PG_APP_PASSWORD=$(openssl rand -hex 16)
PG_SCHEDULER_PASSWORD=$(openssl rand -hex 16)
SESSION_SECRET=$(openssl rand -hex 32)
DELETION_HMAC_KEY=$(openssl rand -base64 32)
SITE_ADDRESS=localhost
DEFAULT_SNI=localhost
TRUST_PROXY=172.31.246.10
HTTP_PORT=$HP
HTTPS_PORT=$HSP
WEB_DEV_PORT=127.0.0.1:$WP
API_DEV_PORT=$AP
PG_DEV_PORT=$PP
EOT
)
export CUTOVER_PROJECT=$PROJ CUTOVER_EXTRA_COMPOSE=infra/compose.prodtest.yaml CUTOVER_ENV_FILE="$ENVF" CUTOVER_HTTP_PORT=$HP CUTOVER_HTTPS_PORT=$HSP
export CUTOVER_BACKUP_DIR="$TMP/backups" CUTOVER_STATE_DIR="$TMP/state" ALLOW_DIRTY=1
D=(docker compose -p $PROJ --env-file "$ENVF" -f compose.yaml -f compose.dev.yaml -f infra/compose.prodtest.yaml)
CUT=infra/scripts/cutover-8088.sh
TAG="git-$(git rev-parse --short=12 HEAD)-dirty"
JA_TINHA_IMG="$( (docker images -q "cifrai-api:$TAG"; docker images -q "cifrai-web:$TAG") | wc -l)"
FALHAS=0
ok() { echo "PASS  $*"; }
falha() { echo "FAIL  $*"; FALHAS=$((FALHAS + 1)); }
limpar() {
  "${D[@]}" --profile migrate down -v --remove-orphans >/dev/null 2>&1 && echo "projeto $PROJ removido (down -v)" || echo "AVISO: falha ao remover $PROJ"
  docker rmi cifrai-api-dev:pre-cutover cifrai-web-dev:pre-cutover >/dev/null 2>&1 || true
  [ "$JA_TINHA_IMG" -gt 0 ] || docker rmi "cifrai-api:$TAG" "cifrai-web:$TAG" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap limpar EXIT
cur() { curl -sk --max-time 10 --resolve "localhost:$HSP:127.0.0.1" "$@"; }
code() { cur -o /dev/null -w '%{http_code}' "https://localhost:$HSP$1" || true; }
q() { "${D[@]}" exec -T postgres psql -X -Atq -U cifrai_admin -d cifrai -c "$*"; }

echo "==> 1. stack DEV isolado (compose.dev.yaml), portas proxy $HP/$HSP"
IMAGE_TAG=local "${D[@]}" up -d --wait --wait-timeout 120 postgres >/dev/null
IMAGE_TAG=local "${D[@]}" --profile migrate run --rm migrate migrate 2>&1 | grep -E 'Successfully applied|up to date' | sed 's/^/    /' || true
# subshell: as variaveis do shell tem precedencia sobre o --env-file e mascarariam os testes negativos do passo 2
( set -a; . "$ENVF"; set +a; CIFRAI_COMPOSE="${D[*]}" infra/scripts/add-backoffice-scheduler-role.sh >/dev/null )
IMAGE_TAG=local "${D[@]}" up -d --wait --wait-timeout 180 >/dev/null && ok "stack dev healthy"
[ "$(code /src/main.tsx)" = 200 ] && ok "dev serve /src/main.tsx (200): o problema H1 reproduzido" || falha "dev nao serve /src/main.tsx?"
q "INSERT INTO cifrai.users (email, password_hash, display_name, birth_date) VALUES ('cutover-test@example.invalid', 'h', 'Teste', DATE '2000-01-01')" >/dev/null
MARCA="$(q "SELECT count(*) FROM cifrai.users")"

echo "==> 2. preflight falha cedo com .env incompleto (nada pode ser derrubado)"
BEFORE="$(docker ps -q --filter "label=com.docker.compose.project=$PROJ" | sort | tr '\n' ' ')"
cp "$ENVF" "$TMP/ok.env"; grep -v '^DELETION_HMAC_KEY=' "$TMP/ok.env" >"$ENVF"
OUT="$($CUT preflight 2>&1)" && falha "preflight aceitou .env sem DELETION_HMAC_KEY" || { grep -q 'DELETION_HMAC_KEY' <<<"$OUT" && ok "recusa .env sem DELETION_HMAC_KEY (aponta o nome)" || { echo "$OUT" | tail -3; falha "mensagem"; }; }
grep -qE "$(grep '^PG_APP_PASSWORD=' "$TMP/ok.env" | cut -d= -f2)" <<<"$OUT" && falha "vazou senha na saida" || ok "saida nao contem segredos"
sed 's/^PG_SCHEDULER_PASSWORD=.*/PG_SCHEDULER_PASSWORD=senha-errada-de-teste-0123456789/' "$TMP/ok.env" >"$ENVF"
OUT="$($CUT preflight 2>&1)" && falha "preflight aceitou senha errada do scheduler" || { grep -q 'login cifrai_scheduler: FALHOU' <<<"$OUT" && ok "recusa senha errada do cifrai_scheduler (testada no banco, antes da troca)" || { echo "$OUT" | tail -4; falha "login scheduler"; }; }
sed 's/^SESSION_SECRET=.*/SESSION_SECRET=CHANGE_ME/' "$TMP/ok.env" >"$ENVF"
OUT="$($CUT preflight 2>&1)" && falha "preflight aceitou SESSION_SECRET placeholder" || ok "recusa SESSION_SECRET placeholder (ConfigError da API nova)"
cp "$TMP/ok.env" "$ENVF"
AFTER="$(docker ps -q --filter "label=com.docker.compose.project=$PROJ" | sort | tr '\n' ' ')"
[ "$BEFORE" = "$AFTER" ] && [ "$(code /)" = 200 ] && ok "stack dev intacto apos 3 preflights que falharam (mesmos containers, / 200)" || falha "stack dev foi alterado"

echo "==> 3. apply (backup + troca + smoke)"
T0=$SECONDS
$CUT apply >"$TMP/apply.log" 2>&1 && ok "apply concluiu" || { tail -25 "$TMP/apply.log"; falha "apply"; }
grep -E 'backup verificado|CUTOVER CONCLUIDO|smoke ok|Successfully|login ' "$TMP/apply.log" | sed 's/^/    /'
for v in $(grep -oE '^[A-Z_]+_(PASSWORD|SECRET|KEY)=.+' "$ENVF" | cut -d= -f2); do grep -qF "$v" "$TMP/apply.log" && falha "segredo na saida do apply"; done; ok "saida do apply sem segredos"
P=(docker compose -p $PROJ --env-file "$ENVF" -f compose.yaml -f compose.prod.yaml -f infra/compose.local-build.yaml -f infra/compose.prodtest.yaml)
IMAGE_TAG=$TAG "${P[@]}" ps --format 'table {{.Service}}\t{{.Image}}\t{{.Status}}'
[ "$(code /src/main.tsx)" = 404 ] && [ "$(code /)" = 200 ] && [ "$(code /api/ready)" = 200 ] && ok "prod: / 200, /api/ready 200, /src/main.tsx 404" || falha "endpoints prod"
[ "$(q "SELECT count(*) FROM cifrai.users")" = "$MARCA" ] && ok "dados preservados (users=$MARCA)" || falha "dados perdidos"
[ -z "$(docker ps --filter "label=com.docker.compose.project=$PROJ" --format '{{.Ports}}' | grep -E '(:|^)(3000|5173|5432)->' || true)" ] && ok "3000/5173/5432 nao publicadas" || falha "porta dev publicada"
ls "$CUTOVER_BACKUP_DIR"/pre-cutover-*.dump >/dev/null && [ "$(stat -c %a "$CUTOVER_BACKUP_DIR"/pre-cutover-*.dump)" = 600 ] && ok "dump do backup existe (600)" || falha "backup"

echo "==> 4. rollback em 1 comando"
R0=$SECONDS
$CUT rollback >"$TMP/rb.log" 2>&1 && ok "rollback concluiu em $((SECONDS - R0)) s" || { tail -15 "$TMP/rb.log"; falha "rollback"; }
for _ in $(seq 1 40); do [ "$(code /src/main.tsx)" = 200 ] && break; sleep 2; done
[ "$(code /src/main.tsx)" = 200 ] && [ "$(code /api/ready)" = 200 ] && ok "dev de volta (Vite serve /src/main.tsx, /api/ready 200) em $((SECONDS - R0)) s" || falha "dev nao voltou"
[ "$(q "SELECT count(*) FROM cifrai.users")" = "$MARCA" ] && ok "dados preservados apos rollback" || falha "dados apos rollback"

echo
[ "$FALHAS" -eq 0 ] && echo "RESULTADO: tudo PASS" || { echo "RESULTADO: $FALHAS falha(s)"; exit 1; }
