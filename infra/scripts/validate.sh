#!/usr/bin/env bash
# Pipeline local de validacao do CifrAI (F0-08). Reutilizavel pelo CI (F0-09).
# Uso: infra/scripts/validate.sh [--stack] [--db] [--e2e] [--help]   (ou: pnpm validate -- --stack)
# Nunca imprime nem le valores do .env: so confere se o arquivo existe.
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"

COM_STACK=0
COM_DB=0
COM_E2E=0
for arg in "$@"; do
  case "$arg" in
    --stack) COM_STACK=1 ;;
    --db) COM_DB=1 ;;
    --e2e) COM_E2E=1 ;;
    -h | --help)
      echo "Uso: infra/scripts/validate.sh [--stack] [--db] [--e2e]"
      echo "  --stack  sobe um stack isolado (projeto cifrai-stacktest, portas livres aleatorias), confere saude e endpoints, derruba so ele no fim"
      echo "  --db     roda Flyway migrate/info/validate, privilegios do cifrai_app e integracao da API num Postgres efemero (projeto cifrai-dbtest)"
      echo "  --e2e    roda o E2E Playwright (mobile 360x640 e desktop 1280x800); exige o Chromium e as libs do sistema (playwright install --with-deps chromium)"
      exit 0
      ;;
    *) echo "Argumento desconhecido: $arg (use --help)" >&2; exit 2 ;;
  esac
done

# pnpm instalado em ~/.local/bin pode nao estar no PATH de shells nao interativos.
if ! command -v pnpm >/dev/null 2>&1 && [ -x "$HOME/.local/bin/pnpm" ]; then
  export PATH="$HOME/.local/bin:$PATH"
fi
if ! command -v pnpm >/dev/null 2>&1; then
  echo "ERRO: pnpm nao encontrado (nem em ~/.local/bin)." >&2
  exit 2
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo "?")"
if [ "$NODE_MAJOR" != "24" ]; then
  echo "AVISO: Node $(node -v 2>/dev/null || echo ausente) em uso; o projeto exige Node 24 (.nvmrc). Resultados locais podem divergir do CI/imagens."
fi

TEM_DOCKER=0
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then TEM_DOCKER=1; fi
TEM_ENV=0
if [ -f "$RAIZ/.env" ]; then TEM_ENV=1; fi

COMPOSE_DEV=(docker compose -f compose.yaml -f compose.dev.yaml)
COMPOSE_BASE=(docker compose -f compose.yaml)

NOMES=()
STATUS=()
TEMPOS=()
FALHOU=0
FALHA_ETAPA=""

registrar() { NOMES+=("$1"); STATUS+=("$2"); TEMPOS+=("$3"); }

# etapa "<nome>" cmd... : executa; em falha registra e marca FALHOU (o chamador para).
etapa() {
  local nome="$1"; shift
  echo
  echo "==> [$nome] $*"
  local ini=$SECONDS
  if "$@"; then
    registrar "$nome" "OK" "$((SECONDS - ini))"
  else
    registrar "$nome" "FALHOU" "$((SECONDS - ini))"
    FALHOU=1
    FALHA_ETAPA="$nome"
  fi
}

pular() {
  echo
  echo "==> [$1] PULADO: $2"
  registrar "$1" "PULADO" "0"
}

resumo() {
  echo
  echo "================ RESUMO DA VALIDACAO ================"
  printf '%-28s %-8s %s\n' "ETAPA" "STATUS" "TEMPO"
  local i
  for i in "${!NOMES[@]}"; do
    printf '%-28s %-8s %ss\n' "${NOMES[$i]}" "${STATUS[$i]}" "${TEMPOS[$i]}"
  done
  echo "-----------------------------------------------------"
  if [ "$FALHOU" -ne 0 ]; then
    echo "RESULTADO: FALHOU na etapa '$FALHA_ETAPA'. Etapas seguintes nao foram executadas."
  elif printf '%s\n' "${STATUS[@]}" | grep -q '^PULADO$'; then
    echo "RESULTADO: OK, mas com etapas PULADAS (nao conta como validacao completa)."
  else
    echo "RESULTADO: OK, todas as etapas passaram."
  fi
}

# ---------- stack ----------
# Stack EFEMERO e isolado (projeto compose cifrai-stacktest, volumes/rede proprios, portas livres escolhidas na hora,
# segredos aleatorios descartados no fim): nunca toca no stack dev nem em 80/443/8088/8443. O teardown e SO deste projeto.
STACK_PROJETO=cifrai-stacktest
STACK_SUBIU=0
COMPOSE_STACKTEST=(docker compose -p "$STACK_PROJETO" -f compose.yaml -f compose.dev.yaml -f infra/compose.stacktest.yaml)

porta_livre() { # porta_livre <porta>: 0 se ninguem escuta/aceita nela
  ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
}
escolher_porta() { # escolher_porta <ja usadas...>: sorteia em 20000-39999, fora de 80/443/8088/8443
  local p t
  for t in $(seq 1 50); do
    p=$((20000 + RANDOM % 20000))
    case " $* " in *" $p "*) continue ;; esac
    if porta_livre "$p"; then echo "$p"; return 0; fi
  done
  return 1
}
stack_ambiente() {
  if [ -z "${ST_HTTP_PORT:-}" ]; then
    ST_HTTP_PORT="$(escolher_porta)" || { echo "ERRO: sem porta livre para o stack de teste" >&2; return 1; }
    ST_HTTPS_PORT="$(escolher_porta "$ST_HTTP_PORT")" || { echo "ERRO: sem porta livre para o stack de teste" >&2; return 1; }
  fi
  : "${ST_ADMIN_PW:=$(openssl rand -hex 16)}"
  : "${ST_MIG_PW:=$(openssl rand -hex 16)}"
  : "${ST_APP_PW:=$(openssl rand -hex 16)}"
  : "${ST_SESSION:=$(openssl rand -hex 32)}"
  export ST_HTTP_PORT ST_HTTPS_PORT ST_ADMIN_PW ST_MIG_PW ST_APP_PW ST_SESSION
}
stackcompose() {
  stack_ambiente || return 1
  HTTP_PORT="$ST_HTTP_PORT" HTTPS_PORT="$ST_HTTPS_PORT" \
    POSTGRES_PASSWORD="$ST_ADMIN_PW" PG_MIG_PASSWORD="$ST_MIG_PW" PG_APP_PASSWORD="$ST_APP_PW" SESSION_SECRET="$ST_SESSION" \
    PG_BACKOFFICE_PASSWORD= PG_BACKOFFICE_OPS_PASSWORD= PG_SCHEDULER_PASSWORD= ADMIN_ENABLED= TRUST_PROXY=172.31.247.10 \
    "${COMPOSE_STACKTEST[@]}" "$@"
}
derrubar_stack() {
  if [ "$STACK_SUBIU" -eq 1 ]; then
    echo
    echo "==> Derrubando o stack de teste ($STACK_PROJETO, down -v)..."
    stackcompose down -v --remove-orphans >/dev/null 2>&1 \
      && echo "Stack de teste removido." || echo "AVISO: falha ao remover o projeto $STACK_PROJETO; confira 'docker compose ls'."
    STACK_SUBIU=0
  fi
}
limpar_stub_db() {
  # O bind mount de arquivo cria um stub vazio (root) em apps/api/scripts; remover se vazio.
  local nome stub
  for nome in app-privileges progress-model admin-privileges admin-functions auth-events-reason account-activity; do
    stub="$RAIZ/apps/api/scripts/$nome.mjs"
    if [ -e "$stub" ] && [ ! -s "$stub" ]; then rm -f "$stub" 2>/dev/null || true; fi
  done
}
ao_sair() {
  local codigo=$?
  derrubar_stack
  derrubar_db
  limpar_stub_db
  trap - EXIT
  exit "$codigo"
}
trap ao_sair EXIT

stack_subir() {
  stack_ambiente || return 1
  echo "projeto $STACK_PROJETO, HTTP $ST_HTTP_PORT, HTTPS $ST_HTTPS_PORT"
  STACK_SUBIU=1
  stackcompose up -d --build api web proxy
}

stack_saudavel() {
  local limite=180 ini=$SECONDS svc id st
  while :; do
    local todos=1
    for svc in api web proxy; do
      id="$(stackcompose ps -q "$svc" 2>/dev/null || true)"
      st="ausente"
      if [ -n "$id" ]; then st="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo ausente)"; fi
      [ "$st" = "healthy" ] || todos=0
    done
    if [ "$todos" -eq 1 ]; then echo "api, web e proxy: healthy"; return 0; fi
    if [ $((SECONDS - ini)) -ge "$limite" ]; then
      echo "ERRO: timeout de ${limite}s esperando os servicos ficarem healthy." >&2
      stackcompose ps >&2 || true
      return 1
    fi
    sleep 3
  done
}

checar_url() { # checar_url <caminho> <trecho esperado no corpo, opcional>
  local caminho="$1" esperado="${2:-}" corpo codigo
  corpo="$(mktemp)"
  codigo="$(curl -sk --max-time 10 -o "$corpo" -w '%{http_code}' "https://localhost:$ST_HTTPS_PORT$caminho" || echo 000)"
  if [ "$codigo" != "200" ]; then
    echo "ERRO: https://localhost:$ST_HTTPS_PORT$caminho respondeu HTTP $codigo (esperado 200)" >&2
    rm -f "$corpo"; return 1
  fi
  if [ -n "$esperado" ] && ! grep -q "$esperado" "$corpo"; then
    echo "ERRO: corpo de $caminho nao contem '$esperado'" >&2
    rm -f "$corpo"; return 1
  fi
  echo "OK  $caminho -> 200 $(head -c 80 "$corpo" | tr -d '\n')"
  rm -f "$corpo"
}

stack_endpoints() {
  checar_url /api/health '"ok"' && checar_url /api/ready '"ready"' && checar_url / '<div id="root"'
}

# ---------- db ----------
# Postgres EFEMERO e isolado (projeto compose cifrai-dbtest, volume proprio, sem porta publicada, senhas aleatorias
# descartadas no fim): nunca toca no banco do stack dev. Nada de .env lido; o compose o le so por interpolacao.
DB_PROJETO=cifrai-dbtest
DB_SUBIU=0
COMPOSE_DBTEST=(docker compose -p "$DB_PROJETO" -f compose.yaml -f compose.dev.yaml -f infra/compose.dbtest.yaml)

db_ambiente() {
  : "${DB_ADMIN_PW:=$(openssl rand -hex 16)}"
  : "${DB_MIG_PW:=$(openssl rand -hex 16)}"
  : "${DB_APP_PW:=$(openssl rand -hex 16)}"
  : "${DB_BO_PW:=$(openssl rand -hex 16)}"
  : "${DB_OPS_PW:=$(openssl rand -hex 16)}"
  : "${DB_SCHEDULER_PW:=$(openssl rand -hex 16)}"
  export DB_ADMIN_PW DB_MIG_PW DB_APP_PW DB_BO_PW DB_OPS_PW DB_SCHEDULER_PW
}
dbcompose() {
  db_ambiente
  POSTGRES_PASSWORD="$DB_ADMIN_PW" PG_MIG_PASSWORD="$DB_MIG_PW" PG_APP_PASSWORD="$DB_APP_PW" PG_BACKOFFICE_PASSWORD="$DB_BO_PW" PG_BACKOFFICE_OPS_PASSWORD="$DB_OPS_PW" PG_SCHEDULER_PASSWORD="$DB_SCHEDULER_PW" \
    SESSION_SECRET="${DB_SESSION_SECRET:-$(printf 'dbtest-%s' "$DB_APP_PW$DB_MIG_PW")}" \
    "${COMPOSE_DBTEST[@]}" "$@"
}
derrubar_db() {
  if [ "$DB_SUBIU" -eq 1 ]; then
    echo
    echo "==> Derrubando o Postgres efemero (down -v)..."
    dbcompose down -v --remove-orphans >/dev/null 2>&1 \
      && echo "Postgres efemero removido." || echo "AVISO: falha ao remover o projeto $DB_PROJETO."
    DB_SUBIU=0
  fi
}
db_subir() {
  DB_SUBIU=1
  dbcompose up -d --build --wait postgres
}
db_flyway() {
  dbcompose --profile migrate run --rm migrate migrate \
    && dbcompose --profile migrate run --rm migrate info \
    && dbcompose --profile migrate run --rm migrate validate
}
db_node() { # db_node <script em db/tests>
  dbcompose run --rm --no-deps \
    -e PGHOST=postgres -e PGPORT=5432 -e PGUSER=cifrai_app -e PGDATABASE=cifrai -e PGPASSWORD="$DB_APP_PW" \
    -v "./db/tests/$1.mjs:/repo/apps/api/scripts/$1.mjs:ro" \
    api node "scripts/$1.mjs"
}
db_privilegios() { db_node app-privileges; }
db_admin_privilegios() { # conecta como cifrai_app, cifrai_mig e cifrai_backoffice (senhas efemeras do projeto de teste)
  dbcompose run --rm --no-deps \
    -e PGHOST=postgres -e PGPORT=5432 -e PGDATABASE=cifrai -e PGPASSWORD="$DB_APP_PW" \
    -e PG_MIG_PASSWORD="$DB_MIG_PW" -e PG_BACKOFFICE_PASSWORD="$DB_BO_PW" -e PG_BACKOFFICE_OPS_PASSWORD="$DB_OPS_PW" -e PG_SCHEDULER_PASSWORD="$DB_SCHEDULER_PW" \
    -v "./db/tests/admin-privileges.mjs:/repo/apps/api/scripts/admin-privileges.mjs:ro" \
    api node scripts/admin-privileges.mjs
}
db_admin_funcoes() { # funcoes SECURITY DEFINER (F1-26.2): mesmas senhas efemeras; grava linhas na auditoria (so em Postgres efemero)
  dbcompose run --rm --no-deps \
    -e PGHOST=postgres -e PGPORT=5432 -e PGDATABASE=cifrai -e PGPASSWORD="$DB_APP_PW" \
    -e PG_MIG_PASSWORD="$DB_MIG_PW" -e PG_BACKOFFICE_PASSWORD="$DB_BO_PW" -e PG_BACKOFFICE_OPS_PASSWORD="$DB_OPS_PW" -e PG_SCHEDULER_PASSWORD="$DB_SCHEDULER_PW" \
    -v "./db/tests/admin-functions.mjs:/repo/apps/api/scripts/admin-functions.mjs:ro" \
    api node scripts/admin-functions.mjs
}
db_progresso() { db_node progress-model; }
db_auth_reason() { # V023: usa cifrai_app e cifrai_mig (senha efemera do projeto de teste)
  dbcompose run --rm --no-deps \
    -e PGHOST=postgres -e PGPORT=5432 -e PGDATABASE=cifrai -e PGPASSWORD="$DB_APP_PW" -e PG_MIG_PASSWORD="$DB_MIG_PW" \
    -v "./db/tests/auth-events-reason.mjs:/repo/apps/api/scripts/auth-events-reason.mjs:ro" \
    api node scripts/auth-events-reason.mjs
}
db_account_activity() { # V025: leitura LGPD do proprio historico (cifrai_app + cifrai_mig efemeros)
  dbcompose run --rm --no-deps \
    -e PGHOST=postgres -e PGPORT=5432 -e PGDATABASE=cifrai -e PGPASSWORD="$DB_APP_PW" -e PG_MIG_PASSWORD="$DB_MIG_PW" \
    -v "./db/tests/account-activity.mjs:/repo/apps/api/scripts/account-activity.mjs:ro" \
    api node scripts/account-activity.mjs
}
db_integracao() {
  # progress-reset/account-deletion/admin(-reads/-actions/-ops).integration.test.ts chamam bo_* (F1-26.3/.5/.6): precisam das senhas efemeras do dono do schema e do back-office
  dbcompose run --rm --no-deps -e RUN_DB_TESTS=1 \
    -e PG_MIG_PASSWORD="$DB_MIG_PW" -e PG_BACKOFFICE_PASSWORD="$DB_BO_PW" -e PG_BACKOFFICE_OPS_PASSWORD="$DB_OPS_PW" -e PG_SCHEDULER_PASSWORD="$DB_SCHEDULER_PW" \
    api pnpm exec vitest run src/routes/auth.integration.test.ts src/routes/progress.integration.test.ts \
    src/routes/progress-reset.integration.test.ts src/routes/activity.integration.test.ts \
    src/routes/account-deletion.integration.test.ts src/routes/account-export.integration.test.ts \
    src/routes/admin.integration.test.ts \
    src/routes/admin-reads.integration.test.ts src/routes/admin-actions.integration.test.ts \
    src/cli/admin-ops.integration.test.ts
}

# ---------- pipeline ----------
echo "CifrAI: validacao local (stack=$COM_STACK db=$COM_DB e2e=$COM_E2E)"

passos_basicos=(
  "format:check|pnpm format:check"
  "lint|pnpm lint"
  "typecheck|pnpm typecheck"
  "test|pnpm test"
  "content:validate|pnpm content:validate"
  "web build|pnpm --filter @cifrai/web build"
)
for p in "${passos_basicos[@]}"; do
  [ "$FALHOU" -eq 0 ] || break
  # shellcheck disable=SC2086
  etapa "${p%%|*}" ${p#*|}
done

if [ "$FALHOU" -eq 0 ] && [ "$COM_E2E" -eq 1 ]; then
  etapa "e2e (Playwright)" pnpm test:e2e
fi

# Etapas que precisam de docker e .env (o compose exige variaveis do .env ate para build).
requisito_docker() {
  if [ "$TEM_DOCKER" -ne 1 ]; then echo "docker indisponivel (comando ausente ou daemon parado)"; return 1; fi
  if [ "$TEM_ENV" -ne 1 ]; then echo ".env ausente (copie de .env.example e preencha)"; return 1; fi
}

if [ "$FALHOU" -eq 0 ]; then
  if motivo="$(requisito_docker)"; then
    etapa "docker build dev" "${COMPOSE_DEV[@]}" build
    [ "$FALHOU" -ne 0 ] || etapa "docker build prod" "${COMPOSE_BASE[@]}" build
  else
    pular "docker build dev" "$motivo"
    pular "docker build prod" "$motivo"
  fi
fi

if [ "$COM_STACK" -eq 1 ] && [ "$FALHOU" -eq 0 ]; then
  if motivo="$(requisito_docker)"; then
    etapa "stack up" stack_subir
    [ "$FALHOU" -ne 0 ] || etapa "stack healthy" stack_saudavel
    [ "$FALHOU" -ne 0 ] || etapa "stack endpoints" stack_endpoints
    derrubar_stack
  else
    pular "stack" "$motivo"
  fi
fi

if [ "$COM_DB" -eq 1 ] && [ "$FALHOU" -eq 0 ]; then
  if motivo="$(requisito_docker)"; then
    etapa "db postgres efemero" db_subir
    [ "$FALHOU" -ne 0 ] || etapa "db flyway migrate/validate" db_flyway
    [ "$FALHOU" -ne 0 ] || etapa "db app-privileges" db_privilegios
    [ "$FALHOU" -ne 0 ] || etapa "db admin-privileges" db_admin_privilegios
    [ "$FALHOU" -ne 0 ] || etapa "db admin-functions" db_admin_funcoes
    [ "$FALHOU" -ne 0 ] || etapa "db progress-model" db_progresso
    [ "$FALHOU" -ne 0 ] || etapa "db auth-events-reason" db_auth_reason
    [ "$FALHOU" -ne 0 ] || etapa "db account-activity" db_account_activity
    [ "$FALHOU" -ne 0 ] || etapa "db integracao da API" db_integracao
    derrubar_db
  else
    pular "db" "$motivo"
  fi
fi

resumo
[ "$FALHOU" -eq 0 ] || exit 1
