#!/usr/bin/env bash
# Prova de deploy/rollback (compose.prod.yaml + deploy.sh + rollback.sh) num stack prod-like EFEMERO:
# projeto cifrai-deploytest, sub-rede 172.31.248.0/24, portas altas em 127.0.0.1, senhas aleatorias, estado de tags em tmp,
# down -v e remocao das tags de teste ao final. Nunca le o .env nem toca no stack dev ou nas portas 80/443/8088/8443/5432.
# Uso: infra/scripts/test-deploy.sh          (SKIP_BUILD=1 reutiliza as imagens ghcr.io/.../cifrai-*:test-a/test-b ja construidas)
# Com `age` no PATH testa o backup criptografado; sem ele usa BACKUP_REQUIRE_ENCRYPTION=0 no caminho feliz (e imprime NAO TESTADO).
set -euo pipefail
RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$RAIZ"

PROJ=cifrai-deploytest
REG=ghcr.io/feliperaac
TA=test-a
TB=test-b
export POSTGRES_PASSWORD="$(openssl rand -hex 16)" PG_MIG_PASSWORD="$(openssl rand -hex 16)" PG_APP_PASSWORD="$(openssl rand -hex 16)"
export SESSION_SECRET="$(openssl rand -hex 32)"
export SITE_ADDRESS=localhost DEFAULT_SNI=localhost TRUSTED_EDGE_PROXIES=192.168.20.203/32
export HTTP_PORT="${TEST_HTTP_PORT:-18080}" HTTPS_PORT="${TEST_HTTPS_PORT:-18443}" TRUST_PROXY=172.31.248.10
export DEPLOY_PROJECT="$PROJ" DEPLOY_EXTRA_COMPOSE=infra/compose.deploytest.yaml DEPLOY_SKIP_PULL=1 DEPLOY_SMOKE_TIMEOUT=60
TMP="$(mktemp -d)"
export CIFRAI_STATE_DIR="$TMP/state" BACKUP_DIR="$TMP/backups"
C=(docker compose -p "$PROJ" -f compose.yaml -f compose.prod.yaml -f infra/compose.deploytest.yaml)
FALHAS=0

limpar() {
  IMAGE_TAG=$TA "${C[@]}" --profile migrate down -v --remove-orphans >/dev/null 2>&1 && echo "projeto $PROJ removido (down -v)" || echo "AVISO: falha ao remover $PROJ"
  docker rmi "$REG/cifrai-api:$TA" "$REG/cifrai-api:$TB" "$REG/cifrai-web:$TA" "$REG/cifrai-web:$TB" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap limpar EXIT
ok() { echo "PASS  $*"; }
falha() { echo "FAIL  $*"; FALHAS=$((FALHAS + 1)); }
estado() { sed -n "s/^$1=//p" "$CIFRAI_STATE_DIR/$PROJ-prod.tags" 2>/dev/null | head -1; }
imagem() { IMAGE_TAG=$TA "${C[@]}" ps --format '{{.Image}}' "$1" 2>/dev/null; }
q() { IMAGE_TAG=$TA "${C[@]}" exec -T postgres psql -X -Atq -U cifrai_admin -d cifrai -c "$*"; }

for p in "$HTTP_PORT" "$HTTPS_PORT"; do
  ss -ltn "sport = :$p" | grep -q LISTEN && { echo "porta $p em uso; defina TEST_HTTP_PORT/TEST_HTTPS_PORT"; exit 2; }
done

echo "==> 1. validacao estatica do compose.prod.yaml"
CFG() { docker compose -f compose.yaml -f compose.prod.yaml --env-file "$1" config "${@:2}"; }
IMAGE_TAG=git-abc1234 CFG .env.example -q && ok "config -q com --env-file .env.example e IMAGE_TAG" || falha "config -q"
SEM_TAG="$(printf 'POSTGRES_PASSWORD=x\nPG_MIG_PASSWORD=x\nPG_APP_PASSWORD=x\nSESSION_SECRET=x\n' >"$TMP/e.env"; env -u IMAGE_TAG docker compose -f compose.yaml -f compose.prod.yaml --env-file "$TMP/e.env" config -q 2>&1 || true)"
echo "$SEM_TAG" | grep -q 'IMAGE_TAG' && ok "IMAGE_TAG e obrigatoria (erro: $(echo "$SEM_TAG" | head -1 | cut -c1-90))" || falha "IMAGE_TAG nao e obrigatoria"
RENDER="$(IMAGE_TAG=git-abc1234 CFG .env.example)"
echo "$RENDER" | grep -E '^\s+image:' | grep -q ':latest\|:local' && falha "imagem com latest/local" || ok "nenhuma imagem latest/local"
echo "$RENDER" | grep -q 'ghcr.io/feliperaac/cifrai-api:git-abc1234' && ok "api/web vem do GHCR com a tag" || falha "imagem GHCR"
echo "$RENDER" | grep -qE '^\s+build:' && falha "build presente em prod" || ok "sem build na VM"
echo "$RENDER" | grep -E 'source: .*/(apps|packages)$' && falha "bind mount de codigo" || ok "sem bind mount de codigo (apps/packages)"
[ "$(echo "$RENDER" | grep -c 'published:')" = 2 ] && ok "so o proxy publica portas (80/443)" || falha "portas publicadas inesperadas"
echo "$RENDER" | grep -q 'INIT_ENV: production' && ok "INIT_ENV=production no postgres" || falha "INIT_ENV"

echo "==> 2. imagens de teste (target prod) com a tag $TA e $TB"
if [ "${SKIP_BUILD:-0}" != 1 ]; then
  for t in $TA $TB; do
    for s in api web; do
      docker build -q -f "infra/docker/$s.Dockerfile" --target prod --label "cifrai.deploytest=$t" -t "$REG/cifrai-$s:$t" . >/dev/null
    done
  done
fi
docker image inspect "$REG/cifrai-api:$TA" "$REG/cifrai-web:$TB" >/dev/null && ok "imagens $TA/$TB presentes"

echo "==> 3. --dry-run nao altera nada"
OUT="$(infra/scripts/deploy.sh --dry-run prod "$TA" 2>&1)" && echo "$OUT" | grep -q '\[dry-run\].*backup.sh' && echo "$OUT" | grep -q '\[dry-run\].*migrate migrate' && ok "dry-run lista backup e migrate" || { echo "$OUT" | tail -5; falha "dry-run"; }
[ -z "$(docker ps -aq --filter label=com.docker.compose.project=$PROJ)" ] && [ -z "$(estado current)" ] && ok "dry-run: nenhum container, nenhum estado" || falha "dry-run alterou algo"
infra/scripts/deploy.sh prod latest >/dev/null 2>&1 && falha "aceitou tag latest" || ok "recusa tag latest"
infra/scripts/deploy.sh staging "$TA" >/dev/null 2>&1 && falha "aceitou ENV invalido" || ok "recusa ENV invalido"

echo "==> 4. deploy A (primeiro deploy: backup pulado por nao haver schema)"
infra/scripts/deploy.sh prod "$TA" >"$TMP/dA.log" 2>&1 && ok "deploy $TA" || { tail -20 "$TMP/dA.log"; falha "deploy $TA"; }
grep -E 'primeiro deploy|/api/ready:|/: 200|Successfully applied' "$TMP/dA.log" | sed 's/^/    /'
[ "$(estado current)" = "$TA" ] && [ -z "$(estado previous)" ] && ok "estado: current=$TA previous=vazio" || falha "estado apos A"
echo "    $(imagem api) | $(imagem web)"
grep -qE "$POSTGRES_PASSWORD|$PG_MIG_PASSWORD|$PG_APP_PASSWORD|$SESSION_SECRET" "$TMP/dA.log" && falha "segredo vazou na saida do deploy" || ok "nenhum segredo na saida do deploy"
q "INSERT INTO cifrai.users (email, password_hash, display_name, birth_date) VALUES ('deploy-test@example.invalid', 'h', 'Teste', DATE '2000-01-01')" >/dev/null
MARCA="$(q "SELECT count(*) FROM cifrai.users")"

echo "==> 5. hardening efetivo dos containers"
for s in postgres api web proxy; do
  CID="$(IMAGE_TAG=$TA "${C[@]}" ps -q $s)"
  R="$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}} {{.HostConfig.RestartPolicy.Name}} {{.State.Health.Status}} {{.HostConfig.Memory}}' "$CID")"
  case "$R" in true\ \[ALL\]\ \[no-new-privileges:true\]\ unless-stopped\ healthy\ *) ok "$s: read_only, cap_drop ALL, no-new-privileges, unless-stopped, healthy, mem=$(echo "$R" | awk '{print $NF}')" ;; *) falha "$s: $R" ;; esac
done
[ -z "$(docker port "$(IMAGE_TAG=$TA "${C[@]}" ps -q postgres)")" ] && ok "postgres sem porta publicada" || falha "postgres publica porta"
FSOUT="$(docker exec "$(IMAGE_TAG=$TA "${C[@]}" ps -q api)" sh -c 'id -u; touch /app/dist/x 2>&1' 2>&1 | tr '\n' ' ' || true)"
case "$FSOUT" in "1000 "*"Read-only"*) ok "api: usuario nao-root (uid 1000) e FS somente leitura" ;; *) falha "api FS/uid: '$FSOUT'" ;; esac
IMAGE_TAG=$TA "${C[@]}" ps

echo "==> 6. deploy B com backup FALHANDO aborta antes do migrate e nao muda nada"
BACKUP_REQUIRE_ENCRYPTION=1 BACKUP_AGE_RECIPIENT= infra/scripts/deploy.sh prod "$TB" >"$TMP/dBf.log" 2>&1 && falha "deploy B passou com backup falho" || ok "deploy B abortou (exit != 0)"
grep -E 'ERRO' "$TMP/dBf.log" | sed 's/^/    /'
grep -q 'migrate (Flyway' "$TMP/dBf.log" && falha "migrate rodou apesar do backup falho" || ok "migrate NAO rodou"
[ "$(estado current)" = "$TA" ] && [[ "$(imagem api)" == *":$TA" ]] && ok "estado e imagem seguem em $TA" || falha "estado mudou apos aborto"

echo "==> 7. deploy B (backup ok + upload simulado)"
mkdir -p "$TMP/offsite"
export BACKUP_UPLOAD_CMD='cp "$BACKUP_FILE" "$BACKUP_SHA256_FILE" '"$TMP/offsite/"
if command -v age >/dev/null 2>&1; then
  age-keygen -o "$TMP/id.txt" >/dev/null 2>&1
  export BACKUP_AGE_RECIPIENT="$(age-keygen -y "$TMP/id.txt")"
  EXT='*.dump.age'
else
  echo "NAO TESTADO: age ausente no PATH (backup criptografado no deploy); usando BACKUP_REQUIRE_ENCRYPTION=0"
  export BACKUP_REQUIRE_ENCRYPTION=0 BACKUP_AGE_RECIPIENT=
  EXT='*.dump'
fi
infra/scripts/deploy.sh prod "$TB" >"$TMP/dB.log" 2>&1 && ok "deploy $TB" || { tail -25 "$TMP/dB.log"; falha "deploy $TB"; }
grep -E 'backup:|enviando|/api/ready:|Schema|up to date|Successfully' "$TMP/dB.log" | sed 's/^/    /'
grep -n 'backup ANTES\|migrate (Flyway\|up -d com' "$TMP/dB.log" | cut -d: -f2- | sed 's/^/    ordem: /'
ls $BACKUP_DIR/$EXT >/dev/null 2>&1 && ok "backup gerado antes do migrate" || falha "sem backup"
ls $TMP/offsite/$EXT >/dev/null 2>&1 && ok "upload simulado entregou o arquivo" || falha "sem upload"
[ "$(estado current)" = "$TB" ] && [ "$(estado previous)" = "$TA" ] && ok "estado: current=$TB previous=$TA" || falha "estado apos B"
[[ "$(imagem api)" == *":$TB" ]] && [[ "$(imagem web)" == *":$TB" ]] && ok "api e web em $TB" || falha "imagens apos B"

echo "==> 8. rollback para A (sem TAG: usa a previous registrada)"
infra/scripts/rollback.sh --dry-run prod >/dev/null 2>&1 && ok "rollback --dry-run" || falha "rollback --dry-run"
infra/scripts/rollback.sh prod >"$TMP/rb.log" 2>&1 && ok "rollback" || { tail -20 "$TMP/rb.log"; falha "rollback"; }
grep -E 'AVISO|rollback |/api/ready:|/: 200' "$TMP/rb.log" | sed 's/^/    /'
[ "$(estado current)" = "$TA" ] && [ "$(estado previous)" = "$TB" ] && ok "estado: current=$TA previous=$TB" || falha "estado apos rollback"
[[ "$(imagem api)" == *":$TA" ]] && ok "api de volta em $TA" || falha "imagem apos rollback"
[ "$(q "SELECT count(*) FROM cifrai.users")" = "$MARCA" ] && ok "dados preservados (users=$MARCA); migracao nao revertida" || falha "dados mudaram"
infra/scripts/rollback.sh prod "$TA" >/dev/null 2>&1 && falha "rollback para a tag ja atual passou" || ok "recusa rollback para a tag atual"
IMAGE_TAG=$TA "${C[@]}" ps

echo "==> 9. backup agendado: units systemd e backup.sh como o unit o chama"
if command -v systemd-analyze >/dev/null 2>&1; then
  mkdir -p "$TMP/units"
  for u in cifrai-backup.service cifrai-backup.timer cifrai-backup-failed.service; do sed "s#/opt/cifrai#$RAIZ#g; s#^User=cifrai#User=$(id -un)#; s#^Group=cifrai#Group=$(id -gn)#; s#^SupplementaryGroups=.*##; s#/etc/cifrai/backup.env#$TMP/backup.env#" "infra/systemd/$u" >"$TMP/units/$u"; done
  : >"$TMP/backup.env"
  V="$(systemd-analyze verify "$TMP/units/cifrai-backup.service" "$TMP/units/cifrai-backup.timer" "$TMP/units/cifrai-backup-failed.service" 2>&1 | grep -v 'docker.service' || true)"
  [ -z "$V" ] && ok "systemd-analyze verify (caminhos /opt/cifrai trocados pelo checkout; grupo docker nao verificado)" || { echo "$V" | sed 's/^/    /'; falha "systemd-analyze verify"; }
else
  echo "NAO TESTADO: systemd-analyze ausente"
fi
# Mesmo ambiente do unit: env -i + valores do backup.env.example preenchidos (formato KEY=valor, aspas simples).
export CIFRAI_COMPOSE="${C[*]}"
SIM() { # SIM <BACKUP_UPLOAD_CMD>: roda backup.sh com ambiente minimo, como o systemd
  env -i PATH="$PATH" HOME="$TMP" IMAGE_TAG=$TA CIFRAI_COMPOSE="$CIFRAI_COMPOSE" POSTGRES_PASSWORD="$POSTGRES_PASSWORD" PG_MIG_PASSWORD="$PG_MIG_PASSWORD" \
    PG_APP_PASSWORD="$PG_APP_PASSWORD" SESSION_SECRET="$SESSION_SECRET" BACKUP_REQUIRE_ENCRYPTION=1 BACKUP_DIR="$TMP/agendado" BACKUP_KEEP_DAYS=14 \
    BACKUP_AGE_RECIPIENT="${BACKUP_AGE_RECIPIENT:-}" BACKUP_UPLOAD_CMD="$1" infra/scripts/backup.sh
}
if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
  SIM 'cp "$BACKUP_FILE" "$BACKUP_SHA256_FILE" '"$TMP/offsite/" >"$TMP/ag.log" 2>&1 && ok "backup.sh (ambiente do unit) com upload simulado" || { tail -5 "$TMP/ag.log"; falha "backup do unit"; }
  [ "$(ls "$TMP"/offsite/*.age | wc -l)" -ge 2 ] && ok "novo arquivo entregue no destino simulado" || falha "upload simulado"
  SIM 'exit 7' >"$TMP/ag2.log" 2>&1 && falha "upload falho retornou 0" || ok "upload falho => backup.sh exit != 0 (dispara OnFailure no systemd)"
  grep -q 'BACKUP_UPLOAD_CMD falhou' "$TMP/ag2.log" && ok "mensagem de erro do upload no log" || falha "sem mensagem de upload"
  SIM 'true' >/dev/null 2>&1 && ok "upload ok => exit 0" || falha "upload true"
  BACKUP_AGE_RECIPIENT= SIM 'true' >/dev/null 2>&1 && falha "sem recipient passou com REQUIRE_ENCRYPTION=1" || ok "sem BACKUP_AGE_RECIPIENT => falha (como o unit exige)"
else
  echo "NAO TESTADO: backup agendado com age (age ausente no PATH)"
fi

echo
[ "$FALHAS" -eq 0 ] && echo "RESULTADO: todas as checagens passaram" || { echo "RESULTADO: $FALHAS falha(s)"; exit 1; }
