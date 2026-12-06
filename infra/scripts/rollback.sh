#!/usr/bin/env bash
# Rollback = redeploy das IMAGENS de uma tag anterior. Uso: infra/scripts/rollback.sh [--dry-run] <ENV: dev|prod> [TAG]
#   Sem TAG usa a "previous" registrada pelo ultimo deploy (estado em $CIFRAI_STATE_DIR, fora do git).
# NAO reverte migracoes: o banco fica no schema novo, e a API antiga precisa ser compativel com ele
# (expandir -> migrar -> contrair). Nao roda backup/migrate (rapido de proposito). Se o schema ficou incompativel
# ou os dados foram corrompidos, o caminho e DR: restore do dump (docs/runbooks/backup-restore.md, secao 4).
# Depois do rollback "current" e "previous" se invertem (um segundo rollback volta para a tag mais nova).
set -euo pipefail
# shellcheck source=lib/deploy-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/deploy-lib.sh"

ARGS=()
for a in "$@"; do
  case "$a" in
    --dry-run) DRY_RUN=1 ;;
    -h | --help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) ARGS+=("$a") ;;
  esac
done
[ "${#ARGS[@]}" -ge 1 ] && [ "${#ARGS[@]}" -le 2 ] || die "uso: rollback.sh [--dry-run] <dev|prod> [TAG]"
ENV_ARG="${ARGS[0]}"
# O estado depende so de ENV/projeto: carrega com uma tag provisoria valida e depois define a real.
validar_env_tag "$ENV_ARG" "rollback-placeholder"
preparar_compose "$ENV_ARG" "rollback-placeholder"
ler_estado
ALVO="${ARGS[1]:-$TAG_ANTERIOR}"
[ -n "$ALVO" ] || die "sem tag anterior registrada ($STATE_FILE); informe a TAG explicitamente"
validar_env_tag "$ENV_ARG" "$ALVO"
[ "$ALVO" != "$TAG_ATUAL" ] || die "a tag $ALVO ja e a atual"
preparar_compose "$ENV_ARG" "$ALVO"
checar_env_file
validar_compose
travar
info "rollback $ENVIRONMENT: $TAG_ATUAL -> $ALVO"
echo "AVISO: as migracoes NAO sao revertidas; a imagem $ALVO precisa ser compativel com o schema atual."

[ "${DEPLOY_SKIP_PULL:-0}" = 1 ] || run "${COMPOSE[@]}" pull api web
subir_e_esperar || die "servicos nao ficaram healthy com $ALVO. Estado NAO atualizado."
smoke || die "smoke test falhou com $ALVO. Estado NAO atualizado."
imagem_em_uso
# current/previous se invertem: previous passa a ser a tag que acabou de sair.
TAG_ANTERIOR=""
gravar_estado "$ALVO"
info "rollback concluido: $ALVO"
