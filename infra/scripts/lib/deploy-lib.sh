#!/usr/bin/env bash
# Funcoes comuns de deploy.sh e rollback.sh (CLAUDE.md secao 7). Fazer `source`, nao executar.
# Variaveis de ambiente (todas opcionais; os testes usam para isolar um projeto efemero):
#   DEPLOY_PROJECT        nome do projeto compose (padrao: o do compose.yaml, "cifrai")
#   DEPLOY_EXTRA_COMPOSE  arquivos compose extras separados por espaco (ex.: infra/compose.deploytest.yaml)
#   DEPLOY_ENV_FILE       arquivo de env do compose (padrao: .env da raiz, lido pelo proprio compose; nunca e impresso)
#   DEPLOY_SKIP_PULL=1    nao faz `pull` (imagens ja presentes no host: testes)
#   DEPLOY_SMOKE_HOST     host do smoke (padrao: SITE_ADDRESS do ambiente ou "localhost")
#   DEPLOY_SMOKE_PORT     porta HTTPS do smoke (padrao: HTTPS_PORT ou 443)
#   DEPLOY_SMOKE_TIMEOUT  segundos de espera pelo /api/ready (padrao 90)
#   DEPLOY_WAIT_TIMEOUT   segundos de espera pelo healthy (padrao 180)
#   CIFRAI_STATE_DIR      estado de tags (padrao ~/.local/state/cifrai), fora do git
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$RAIZ"

DRY_RUN=0
die() { echo "ERRO: $*" >&2; exit 1; }
info() { echo "==> $*"; }

# run <cmd...>: executa, ou so imprime em --dry-run.
run() {
  if [ "$DRY_RUN" -eq 1 ]; then echo "[dry-run] $*"; else "$@"; fi
}

validar_env_tag() { # validar_env_tag <ENV> <TAG>
  case "$1" in dev | prod) ;; *) die "ENV deve ser dev ou prod (recebido: '$1')" ;; esac
  [[ "$2" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "TAG invalida: '$2'"
  [ "$2" != latest ] || die "TAG 'latest' e proibida (use git-<sha> ou vX.Y.Z)"
}

preparar_compose() { # preparar_compose <ENV> <TAG>
  ENVIRONMENT="$1"
  IMAGE_TAG="$2"
  export IMAGE_TAG
  COMPOSE=(docker compose)
  [ -z "${DEPLOY_PROJECT:-}" ] || COMPOSE+=(-p "$DEPLOY_PROJECT")
  COMPOSE+=(-f compose.yaml -f compose.prod.yaml)
  local f
  for f in ${DEPLOY_EXTRA_COMPOSE:-}; do COMPOSE+=(-f "$f"); done
  [ -z "${DEPLOY_ENV_FILE:-}" ] || COMPOSE+=(--env-file "$DEPLOY_ENV_FILE")
  # backup.sh e harden-postgres.sh usam CIFRAI_COMPOSE: mesmo projeto, mesmos overrides.
  export CIFRAI_COMPOSE="${COMPOSE[*]}"
  STATE_DIR="${CIFRAI_STATE_DIR:-$HOME/.local/state/cifrai}"
  STATE_FILE="$STATE_DIR/${DEPLOY_PROJECT:-cifrai}-$ENVIRONMENT.tags"
}

checar_env_file() { # prod: o .env tem segredos e precisa ser 600/400
  local f="${DEPLOY_ENV_FILE:-$RAIZ/.env}"
  [ -f "$f" ] || return 0
  local modo
  modo="$(stat -c %a "$f")"
  if [ "$ENVIRONMENT" = prod ] && [ "$modo" != 600 ] && [ "$modo" != 400 ]; then
    die "$f tem permissao $modo; em prod use chmod 600 (contem segredos)"
  fi
}

validar_compose() {
  info "validando compose (IMAGE_TAG=$IMAGE_TAG)"
  "${COMPOSE[@]}" config -q || die "compose invalido (variavel obrigatoria faltando?)"
}

travar() { # um deploy por vez
  [ "$DRY_RUN" -eq 0 ] || return 0
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  exec 9>"$STATE_DIR/.lock"
  flock -n 9 || die "outro deploy/rollback em andamento ($STATE_DIR/.lock)"
}

ler_estado() { # define TAG_ATUAL e TAG_ANTERIOR (vazias se nao houver)
  TAG_ATUAL=""
  TAG_ANTERIOR=""
  [ -f "$STATE_FILE" ] || return 0
  TAG_ATUAL="$(sed -n 's/^current=//p' "$STATE_FILE" | head -1)"
  TAG_ANTERIOR="$(sed -n 's/^previous=//p' "$STATE_FILE" | head -1)"
}

gravar_estado() { # gravar_estado <nova tag>: so chamar APOS healthy + smoke
  local nova="$1" anterior="$TAG_ANTERIOR"
  [ "$nova" = "$TAG_ATUAL" ] || anterior="$TAG_ATUAL"
  [ "$DRY_RUN" -eq 0 ] || { echo "[dry-run] estado: current=$nova previous=$anterior ($STATE_FILE)"; return 0; }
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  printf 'current=%s\nprevious=%s\nupdated=%s\n' "$nova" "$anterior" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$STATE_FILE.tmp"
  chmod 600 "$STATE_FILE.tmp"
  mv "$STATE_FILE.tmp" "$STATE_FILE"
  info "estado: current=$nova previous=${anterior:-<nenhuma>}"
}

subir_e_esperar() { # up -d com a tag e espera todos healthy
  run "${COMPOSE[@]}" up -d --remove-orphans --wait --wait-timeout "${DEPLOY_WAIT_TIMEOUT:-180}"
  [ "$DRY_RUN" -eq 1 ] || "${COMPOSE[@]}" ps
}

smoke() { # /api/ready e / pelo proxy (TLS interno => -k; com TLS_MODE=<e-mail> valida a cadeia)
  local host="${DEPLOY_SMOKE_HOST:-${SITE_ADDRESS:-localhost}}" porta="${DEPLOY_SMOKE_PORT:-${HTTPS_PORT:-443}}"
  host="${host%%,*}"; host="${host//[[:space:]]/}"; host="${host:-localhost}" # SITE_ADDRESS pode ser lista do Caddy: usa a 1a entrada
  host="${host#https://}"
  host="${host%%[:/]*}"
  local curl_tls=(-k)
  [ "${TLS_MODE:-internal}" = internal ] || curl_tls=()
  if [ "$DRY_RUN" -eq 1 ]; then echo "[dry-run] smoke: curl https://$host:$porta/api/ready e /"; return 0; fi
  info "smoke: https://$host:$porta/api/ready"
  local fim=$((SECONDS + ${DEPLOY_SMOKE_TIMEOUT:-90})) corpo=""
  until corpo="$(curl -fsS --max-time 5 "${curl_tls[@]}" --resolve "$host:$porta:127.0.0.1" "https://$host:$porta/api/ready" 2>/dev/null)"; do
    [ "$SECONDS" -lt "$fim" ] || return 1
    sleep 2
  done
  echo "    /api/ready: $corpo"
  curl -fsS --max-time 5 -o /dev/null "${curl_tls[@]}" --resolve "$host:$porta:127.0.0.1" "https://$host:$porta/" || return 1
  echo "    /: 200"
}

imagem_em_uso() { # imprime servico=imagem para o relatorio
  [ "$DRY_RUN" -eq 1 ] || "${COMPOSE[@]}" ps --format '{{.Service}}={{.Image}}' api web | sort
}
