#!/usr/bin/env bash
# Deploy de uma tag de imagem (CLAUDE.md secao 7). Uso: infra/scripts/deploy.sh [--dry-run] <ENV: dev|prod> <TAG>
#   TAG = git-<sha> (ou vX.Y.Z) ja publicada no GHCR pelo CI. Sem `latest`. Mesma imagem em dev e prod; so o .env muda.
# Passos: valida -> pull -> (postgres up) -> backup.sh [prod; ABORTA se falhar] -> harden-postgres.sh -> migrate
#         -> up -d --wait (healthy) -> smoke /api/ready e / -> registra a tag anterior (para rollback.sh).
# Migracoes NAO sao revertidas por rollback: seja compativel (expandir -> migrar -> contrair). DR = restore (docs/runbooks/backup-restore.md).
# Variaveis: ver infra/scripts/lib/deploy-lib.sh. Backup: BACKUP_* (backup.sh), em especial BACKUP_AGE_RECIPIENT;
#   a criptografia e obrigatoria por padrao (BACKUP_REQUIRE_ENCRYPTION=1) e este script NAO a desliga.
#   DEPLOY_BACKUP=1 forca backup em dev; no primeiro deploy (banco sem schema) nao ha o que salvar e o passo e pulado.
#   DEPLOY_ALLOW_CHECKOUT_MISMATCH=1: aceita checkout git diferente de git-<sha> (as migrations/config vem do checkout!).
set -euo pipefail
# shellcheck source=lib/deploy-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/deploy-lib.sh"

ARGS=()
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;;
    -h | --help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) ARGS+=("$a") ;;
  esac
done
[ "${#ARGS[@]}" -eq 2 ] || die "uso: deploy.sh [--dry-run] <dev|prod> <TAG>"
validar_env_tag "${ARGS[0]}" "${ARGS[1]}"
preparar_compose "${ARGS[0]}" "${ARGS[1]}"
checar_env_file
validar_compose
travar
ler_estado
info "deploy $ENVIRONMENT tag=$IMAGE_TAG (atual: ${TAG_ATUAL:-<nenhuma>}, anterior: ${TAG_ANTERIOR:-<nenhuma>})$([ "$DRY_RUN" -eq 1 ] && echo ' [DRY-RUN]')"

# As migrations, o Caddyfile e o init do Postgres vem do checkout: ele precisa ser o commit da tag.
if [[ "$IMAGE_TAG" =~ ^git-([0-9a-f]{7,40})$ ]] && git rev-parse --git-dir >/dev/null 2>&1; then
  if [[ "$(git rev-parse HEAD)" != "${BASH_REMATCH[1]}"* ]] && [ "${DEPLOY_ALLOW_CHECKOUT_MISMATCH:-0}" != 1 ]; then
    die "checkout em $(git rev-parse --short HEAD), mas a tag e $IMAGE_TAG: faca git checkout do commit (migrations e config vem do checkout) ou DEPLOY_ALLOW_CHECKOUT_MISMATCH=1"
  fi
fi

[ "${DEPLOY_SKIP_PULL:-0}" = 1 ] || run "${COMPOSE[@]}" pull api web

info "postgres up (necessario para backup e migrate)"
run "${COMPOSE[@]}" up -d --wait --wait-timeout "${DEPLOY_WAIT_TIMEOUT:-180}" postgres

# Primeiro deploy: sem schema nao ha o que salvar (backup.sh exige ao menos uma tabela com dados).
TEM_SCHEMA=0
if [ "$DRY_RUN" -eq 0 ]; then
  TEM_SCHEMA="$("${COMPOSE[@]}" exec -T postgres psql -X -Atq -U cifrai_admin -d cifrai -c "SELECT to_regclass('cifrai.flyway_schema_history') IS NOT NULL" 2>/dev/null | tr -d '[:space:]' || true)"
  case "$TEM_SCHEMA" in t) TEM_SCHEMA=1 ;; f) TEM_SCHEMA=0 ;; *) die "nao consegui consultar o banco para decidir o backup" ;; esac
else
  TEM_SCHEMA=1
fi

if [ "$ENVIRONMENT" = prod ] || [ "${DEPLOY_BACKUP:-0}" = 1 ]; then
  if [ "$TEM_SCHEMA" -eq 1 ]; then
    info "backup ANTES do migrate (aborta o deploy se falhar)"
    run infra/scripts/backup.sh || die "backup falhou: deploy abortado ANTES do migrate; nada foi alterado (tag atual segue ${TAG_ATUAL:-<nenhuma>})"
  else
    info "primeiro deploy (banco sem schema cifrai): backup pulado"
  fi
else
  info "ENV=dev: backup pulado (DEPLOY_BACKUP=1 para forcar)"
fi

run infra/scripts/harden-postgres.sh
info "migrate (Flyway, cifrai_mig)"
run "${COMPOSE[@]}" --profile migrate run --rm migrate migrate

info "up -d com IMAGE_TAG=$IMAGE_TAG e espera healthy"
subir_e_esperar || die "servicos nao ficaram healthy; tag anterior: ${TAG_ANTERIOR:-${TAG_ATUAL:-<nenhuma>}} (rollback: infra/scripts/rollback.sh $ENVIRONMENT <tag>). Estado NAO atualizado."

smoke || die "smoke test falhou (/api/ready ou /). Estado NAO atualizado; rollback: infra/scripts/rollback.sh $ENVIRONMENT ${TAG_ATUAL:-<tag-anterior>}"
imagem_em_uso
gravar_estado "$IMAGE_TAG"
info "deploy concluido: $IMAGE_TAG"
echo "Lembrete: rollback.sh reverte so as imagens; as migracoes ficam aplicadas (compatibilidade expandir->migrar->contrair)."
