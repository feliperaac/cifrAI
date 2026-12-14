# Runbook: VM de produção (192.168.20.231) e deploy por GitHub Actions

Topologia: Cloudflare (TLS público + Access) → `cloudflared` + nginx na borda (192.168.20.203, `infra/edge/`) → Caddy do CifrAI em `192.168.20.231:8443` (HTTP 8088).
Deploy: workflow `deploy-prod` (dispatch + aprovação) → runner self-hosted na própria VM (**só conexões de saída**) → `infra/scripts/deploy.sh prod git-<sha>`.
Complementa `deploy.md`, `backup-agendado.md`, `backup-restore.md`, `papel-backoffice.md`, `admin-deploy.md`. Nada aqui foi executado na VM real: rode na ordem e confira cada verificação.

Premissas: Ubuntu/Debian, Docker 29.x + Compose v5 já instalados, `.env` de produção já criado em `/opt/cifrai/.env`, checkout em `/opt/cifrai`, repo `feliperaac/cifrAI` (público; imagens em `ghcr.io/feliperaac/cifrai-{api,web}`).
Comandos com `sudo` rodam como o seu usuário administrador (hoje `cifrai`). Se ele já tem sudo, ele fica como **admin humano**; o runner e os dados operacionais ficam num usuário separado.

## 0. Aviso sobre repo público + runner self-hosted
Qualquer workflow do repo que use `runs-on: self-hosted` executa código na VM de produção. Por isso: (1) o único workflow com o label `cifrai-prod` é `deploy-prod`/`rollback-prod`, só `workflow_dispatch`, só em `main`, atrás de aprovação;
(2) PRs de fork nunca rodam (seção 9); (3) ninguém além de você tem permissão de escrita no repo; (4) revise toda mudança em `.github/workflows/` antes de mergear, porque quem altera um workflow na `main` controla o que roda no runner;
(5) o usuário do runner está no grupo `docker`, o que **equivale a root** na VM (limite real da arquitetura; mitigado pelas regras acima, firewall e backups fora da VM). Se isso for inaceitável, use o deploy manual (`deploy.md`) e não instale o runner.

## 1. Usuários e diretórios
```
# usuário do runner: sem sudo, sem senha, só grupo docker
sudo adduser --disabled-password --gecos "GitHub runner CifrAI" ghrunner
sudo usermod -aG docker ghrunner
id ghrunner                                   # NÃO pode listar sudo/admin/wheel
sudo -l -U ghrunner                           # "not allowed to run sudo"

# o ghrunner é dono do checkout, do .env, dos backups e do estado de deploy (tags current/previous em ~ghrunner/.local/state/cifrai)
sudo chown -R ghrunner:ghrunner /opt/cifrai
sudo chmod 600 /opt/cifrai/.env
sudo install -d -m 700 -o ghrunner -g ghrunner /var/backups/cifrai
sudo install -d -m 750 -o root -g ghrunner /etc/cifrai
```
Faça operações manuais de deploy/rollback sempre como esse usuário (`sudo -iu ghrunner`), senão o estado `current/previous` fica dividido entre usuários.
Se o seu usuário `cifrai` ficou dono de algo em `/opt/cifrai`, o `chown -R` acima resolve. Se o checkout foi clonado por SSH/credencial, confirme que `git fetch` funciona como ghrunner:
```
sudo -iu ghrunner bash -c 'cd /opt/cifrai && git remote -v && git fetch origin main && git status -sb'
# se o remote for ssh sem chave do ghrunner: git remote set-url origin https://github.com/feliperaac/cifrAI.git   (repo público, sem credencial)
```

## 2. Firewall (Docker contorna o ufw)
As portas publicadas pelo Compose (8088/8443) entram por DNAT e vão pela cadeia FORWARD, **não pela INPUT** que o ufw controla: `ufw deny 8443` não bloqueia nada. Usamos o ufw só para SSH/INPUT e a cadeia `DOCKER-USER` para as portas dos containers.
Binding por IP (`192.168.20.231:8443:443`) não resolve: restringe a interface local, não a origem, e exigiria mudar o `compose.yaml`.

### 2.1 ufw (SSH só da LAN; o resto de INPUT fechado)
```
sudo apt install -y ufw
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow from 192.168.20.0/24 to any port 22 proto tcp comment 'ssh LAN'
sudo ufw enable            # confirme que você está na LAN e tem outra sessão SSH aberta antes
sudo ufw status verbose
```
Se o SSH escuta em outra porta, ajuste. O runner só faz conexões de saída (HTTPS para github.com), então não precisa de regra de entrada.

### 2.2 DOCKER-USER (8088/8443 só para a borda 192.168.20.203)
Script e unit systemd (persistente, reaplicado quando o Docker reinicia):
```
sudo tee /usr/local/sbin/cifrai-firewall.sh >/dev/null <<'EOF'
#!/usr/bin/env bash
# Portas publicadas pelo Docker (8088/8443): so a borda acessa. Idempotente.
set -euo pipefail
EDGE=192.168.20.203
CHAIN=CIFRAI-FW
iptables -N "$CHAIN" 2>/dev/null || true
iptables -F "$CHAIN"
# ctorigdstport = porta ORIGINAL (antes do DNAT do Docker, que a troca por 80/443 do container)
for p in 8088 8443; do
  iptables -A "$CHAIN" -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" --ctdir ORIGINAL -s "$EDGE" -j RETURN
  iptables -A "$CHAIN" -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" --ctdir ORIGINAL -j DROP
done
iptables -A "$CHAIN" -j RETURN
iptables -C DOCKER-USER -j "$CHAIN" 2>/dev/null || iptables -I DOCKER-USER 1 -j "$CHAIN"
EOF
sudo chmod 755 /usr/local/sbin/cifrai-firewall.sh

sudo tee /etc/systemd/system/cifrai-firewall.service >/dev/null <<'EOF'
[Unit]
Description=CifrAI: DOCKER-USER (8088/8443 so da borda)
After=docker.service
Requires=docker.service
PartOf=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/cifrai-firewall.sh
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now cifrai-firewall.service
sudo iptables -S DOCKER-USER ; sudo iptables -S CIFRAI-FW
```
`conntrack`/`iptables` precisam estar instalados (`sudo apt install -y iptables`); confirme o backend com `docker info | grep -i -E 'firewall|nftables'` (esperado: iptables). Se o Docker estiver em modo nftables, as regras acima não valem: avise antes de seguir.
Teste (a partir de OUTRA máquina da LAN que não seja a borda, e depois da borda):
```
curl -k -m 5 https://192.168.20.231:8443/api/ready    # da LAN (não borda): timeout/recusado
curl -k -m 5 https://192.168.20.231:8443/api/ready    # da 192.168.20.203: {"status":"ready"} (precisa do stack no ar)
sudo ss -tlnp | grep -E ':(8088|8443)\b'              # escuta em 0.0.0.0 é esperado; quem filtra é o DOCKER-USER
```
O smoke do deploy (`curl` para `127.0.0.1:8443` a partir da própria VM) não passa pela FORWARD e continua funcionando.

## 3. Backup: chave `age`, destino fora da VM, timer
O `backup.sh` (chamado pelo `deploy.sh` em prod, e pelo timer) exige: `BACKUP_AGE_RECIPIENT` (chave **pública** `age1...`), `BACKUP_UPLOAD_CMD` (cópia fora da VM; obrigatória por padrão) e `BACKUP_DIR` (o workflow usa `/var/backups/cifrai`).
Se faltar um deles, o backup falha e o deploy **aborta antes do migrate**. O dump usa `cifrai_mig` por socket Unix no container (sem senha), retenção local `BACKUP_KEEP_DAYS` (14), e grava `<dump>.audit-anchor`, que o `BACKUP_UPLOAD_CMD` precisa enviar também (`$BACKUP_ANCHOR_FILE`).

### 3.1 Chave age (no SEU notebook, nunca na VM)
```
sudo apt install -y age                              # no notebook
age-keygen -o cifrai-backup.key && chmod 600 cifrai-backup.key   # PRIVADA: cofre de senhas + cópia offline; sem ela os backups são irrecuperáveis
age-keygen -y cifrai-backup.key                      # imprime age1...: só esta vai para a VM
```
Na VM: `sudo apt install -y age` (só o binário).

### 3.2 Destino fora da VM (escolha UM)
**A) rsync/ssh para outro host do homelab (recomendado: simples e sem custo).** No host de destino (ex.: NAS), crie um usuário `cifrai-bkp` e a pasta `/srv/backups/cifrai`. Na VM, gere uma chave só para isso e restrinja-a no destino:
```
sudo -iu ghrunner ssh-keygen -t ed25519 -N '' -C cifrai-backup -f /home/ghrunner/.ssh/backup_ed25519
sudo -iu ghrunner cat /home/ghrunner/.ssh/backup_ed25519.pub        # copie
# no destino, em ~cifrai-bkp/.ssh/authorized_keys (uma linha; só escreve nessa pasta, sem shell):
#   restrict,command="rrsync -wo /srv/backups/cifrai" ssh-ed25519 AAAA... cifrai-backup
# (rrsync vem com o pacote rsync: /usr/bin/rrsync ou /usr/share/doc/rsync/scripts/rrsync). -wo = só escrita.
sudo -iu ghrunner ssh-keyscan -H <host-destino> | sudo -u ghrunner tee -a /home/ghrunner/.ssh/known_hosts >/dev/null
```
Com `-wo` a VM não consegue apagar nem ler backups antigos do destino: um atacante na VM não destrói o histórico. A retenção no destino é sua (cron `find ... -mtime +60 -delete` lá).
`BACKUP_UPLOAD_CMD='rsync -e "ssh -i /home/ghrunner/.ssh/backup_ed25519 -o BatchMode=yes" "$BACKUP_FILE" "$BACKUP_SHA256_FILE" "$BACKUP_ANCHOR_FILE" cifrai-bkp@<host-destino>:./'`
**B) rclone para nuvem** (B2/S3/Drive): `sudo apt install -y rclone`, `sudo -iu ghrunner rclone config` (remoto `remoto`; use credencial só com escrita no prefixo, se o provedor permitir), e
`BACKUP_UPLOAD_CMD='rclone copy "$BACKUP_FILE" remoto:cifrai/ && rclone copy "$BACKUP_SHA256_FILE" remoto:cifrai/ && rclone copy "$BACKUP_ANCHOR_FILE" remoto:cifrai/'`. O dump já sai criptografado (age); a nuvem não vê dados.

### 3.3 `/etc/cifrai/backup.env` (sem segredos; modelo em `infra/systemd/backup.env.example`)
```
sudo install -m 0640 -o root -g ghrunner /opt/cifrai/infra/systemd/backup.env.example /etc/cifrai/backup.env
sudoedit /etc/cifrai/backup.env       # BACKUP_AGE_RECIPIENT=age1...  e  BACKUP_UPLOAD_CMD='...'  (uma opção acima; aspas simples)
```
O `deploy-prod` carrega este arquivo (`. /etc/cifrai/backup.env`) antes do `deploy.sh`, então a sintaxe precisa servir ao shell **e** ao systemd: `CHAVE=valor`, aspas simples no comando, sem `export`.
Teste o upload sem depender do banco: `sudo -iu ghrunner bash -c 'cd /opt/cifrai && echo teste > /tmp/t && sha256sum /tmp/t > /tmp/t.sha256 && set -a && . /etc/cifrai/backup.env && set +a && BACKUP_FILE=/tmp/t BACKUP_SHA256_FILE=/tmp/t.sha256 BACKUP_ANCHOR_FILE=/tmp/t.sha256 bash -c "$BACKUP_UPLOAD_CMD"'` e veja os arquivos no destino (apague depois).

### 3.4 Timer diário (03:15 America/Rio_Branco)
Use os units de `infra/systemd/`, trocando o usuário e os caminhos por um drop-in (sem editar o arquivo do repositório):
```
sudo cp /opt/cifrai/infra/systemd/cifrai-backup{.service,.timer} /opt/cifrai/infra/systemd/cifrai-backup-failed.service /etc/systemd/system/
sudo mkdir -p /etc/systemd/system/cifrai-backup.service.d
sudo tee /etc/systemd/system/cifrai-backup.service.d/vm.conf >/dev/null <<'EOF'
[Service]
User=ghrunner
Group=ghrunner
StateDirectory=
Environment=BACKUP_DIR=/var/backups/cifrai
Environment=HOME=/home/ghrunner
ReadWritePaths=
ReadWritePaths=/var/backups/cifrai
ProtectHome=read-only
EOF
sudo systemd-analyze verify /etc/systemd/system/cifrai-backup.{service,timer}
sudo systemctl daemon-reload && sudo systemctl enable --now cifrai-backup.timer
sudo systemctl start cifrai-backup.service && sudo journalctl -u cifrai-backup.service -n 40 --no-pager   # só depois do stack no ar (seção 6)
systemctl list-timers cifrai-backup.timer
```
O unit exige o `postgres` do compose rodando (o `backup.sh` usa `docker compose exec`); o `CIFRAI_COMPOSE` padrão do script é `docker compose -f compose.yaml`; como o `compose.yaml` base exige variáveis do `.env`, funciona com o `.env` de `/opt/cifrai`. Se o primeiro `start` acusar permissão
(ProtectSystem/`ProtectHome`/socket do docker), ajuste o drop-in: o hardening do unit só foi validado com `systemd-analyze verify`. Restore e prova periódica: `backup-restore.md` e `backup-agendado.md` (seção 4).

## 4. Runner self-hosted (serviço systemd)
Versão atual do runner: veja https://github.com/actions/runner/releases (use a mais recente; o runner se auto-atualiza). Token de registro: seção 8 (expira em 1 h, uso único).
```
sudo -iu ghrunner
mkdir -p ~/actions-runner && cd ~/actions-runner
VER=<versao sem o v, ex.: 2.330.0>
curl -fsSLO "https://github.com/actions/runner/releases/download/v${VER}/actions-runner-linux-x64-${VER}.tar.gz"
# confira o SHA-256 publicado na página da release:
echo "<sha256>  actions-runner-linux-x64-${VER}.tar.gz" | sha256sum -c -
tar xzf actions-runner-linux-x64-${VER}.tar.gz
./config.sh --url https://github.com/feliperaac/cifrAI --token <TOKEN_DE_REGISTRO> \
  --name cifrai-prod-vm --labels cifrai-prod --work _work --unattended --disableupdate=false
exit        # volta ao usuário administrador
```
Os labels automáticos `self-hosted`, `linux`, `x64` mais `cifrai-prod` casam com `runs-on: [self-hosted, linux, cifrai-prod]`. Instale como serviço (precisa de sudo, **o ghrunner não precisa**):
```
cd /home/ghrunner/actions-runner
sudo ./svc.sh install ghrunner
sudo ./svc.sh start
sudo ./svc.sh status                  # active (running)
```
Verifique: Settings > Actions > Runners deve mostrar `cifrai-prod-vm` **Idle**. Logs: `journalctl -u 'actions.runner.*' -f`.
Não use `--ephemeral` (exigiria reregistro a cada job). Não instale o runner como root nem dê sudo ao `ghrunner`. Remover: `sudo ./svc.sh uninstall` e `./config.sh remove --token <token de remoção>` como ghrunner.
O runner usa `docker` e `git` do host (já presentes). O `docker login` do workflow usa um `DOCKER_CONFIG` temporário do job (apagado no fim); o plugin `docker compose` precisa estar instalado no sistema (`/usr/libexec/docker/cli-plugins`), não só em `~/.docker`.

## 5. Papéis extras no banco (antes do primeiro deploy)
O init do Postgres só cria `cifrai_admin`/`cifrai_mig`/`cifrai_app` (e `cifrai_backoffice`/`ops` se as senhas estiverem no `.env`). **`cifrai_scheduler` não é criado pelo init** e a API de produção recusa subir sem ele (agendador de exclusão de conta): crie-o com o postgres no ar, antes do deploy:
```
sudo -iu ghrunner
cd /opt/cifrai
export IMAGE_TAG=git-<sha-do-primeiro-deploy>      # só para o compose resolver as imagens
docker compose -f compose.yaml -f compose.prod.yaml up -d --wait postgres
export PG_SCHEDULER_PASSWORD="$(grep '^PG_SCHEDULER_PASSWORD=' .env | cut -d= -f2-)"    # o valor que já está no .env; não imprima
INIT_ENV=production CIFRAI_COMPOSE='docker compose -f compose.yaml -f compose.prod.yaml' infra/scripts/add-backoffice-scheduler-role.sh
unset PG_SCHEDULER_PASSWORD
```
Rode o mesmo script **de novo depois do 1º deploy** (a V022 concede por nome; o rerun fecha qualquer GRANT faltante; é idempotente). Se ligar o admin (`ADMIN_ENABLED=1`, `admin-deploy.md`), faça igual com `add-backoffice-role.sh` (senha no `.env`) e,
**opcionalmente**, o papel `ops` só para o CLI da VM: `PG_BACKOFFICE_OPS_PASSWORD="$(openssl rand -hex 24)" INIT_ENV=production CIFRAI_COMPOSE='docker compose -f compose.yaml -f compose.prod.yaml' infra/scripts/add-backoffice-ops-role.sh` (guarde a senha no gerenciador; **nunca** no `.env`). Detalhes: `papel-backoffice.md`.
O `.env` precisa ter `PG_SCHEDULER_PASSWORD`, `DELETION_HMAC_KEY` (+ `_VERSION`) e `TRUSTED_EDGE_PROXIES=192.168.20.203/32`, `APP_ORIGINS` coerentes com o domínio (`.env.example`).

## 6. Primeiro deploy
1. Garanta que o CI desta `main` rodou **depois** da mudança que publica a tag `git-<sha>` (o `ci.yml` agora publica `:<sha>` e `:git-<sha>`); commits só de `docs/**` não geram imagem. Pegue o SHA de um commit com CI verde: `gh run list --workflow ci.yml --branch main --status success -L 3` e `git rev-parse origin/main`.
2. Deploy pelo GitHub: Actions > **deploy-prod** > Run workflow (branch `main`) > `tag` = `git-<sha>` ou só o sha. O job `verificar` roda sozinho; o job `deploy` fica **Waiting** até você aprovar o environment `production`.
3. O `deploy.sh` faz: valida o compose → `pull` → sobe o postgres → (banco sem schema: **backup pulado**, só no 1º deploy) → `harden-postgres.sh` → `migrate` (Flyway) → `up -d --wait` → smoke `/api/ready` e `/` → grava o estado. Nos deploys seguintes há **backup antes do migrate** e o deploy aborta se ele falhar (inclusive o upload).
4. Alternativa manual (mesma coisa, sem GitHub): `sudo -iu ghrunner`, `cd /opt/cifrai && git fetch origin main && git checkout --detach <sha-completo> && set -a && . /etc/cifrai/backup.env && set +a && export BACKUP_DIR=/var/backups/cifrai DEPLOY_SMOKE_HOST=cifrai.feliperalab.com DEPLOY_SMOKE_PORT=8443 && infra/scripts/deploy.sh --dry-run prod git-<sha-completo>` (retire `--dry-run` para valer; pacote privado: `docker login ghcr.io` antes).
5. Ao terminar, rode de novo `add-backoffice-scheduler-role.sh` (seção 5), a seção 7 e um backup manual (`sudo systemctl start cifrai-backup.service`) para provar o upload.

## 7. Teste de rollback (faça em uma janela, depois do 2º deploy)
Precisa de duas tags já deployadas (a `previous` só existe depois do 2º deploy). Antes, confirme que a release nova **não** fez migração destrutiva (rollback não reverte o banco; a imagem antiga precisa ser compatível).
```
sudo -iu ghrunner cat ~/.local/state/cifrai/cifrai-prod.tags            # current= / previous=
```
Actions > **rollback-prod** > Run workflow > `tag` vazio (usa a `previous`) ou `git-<sha 40 hex>` > aprovar. Esperado: `rollback concluido`, smoke ok, `current` e `previous` invertidos. Reverta o rollback rodando-o de novo (volta à tag nova).
Em falha de healthy/smoke o estado não é atualizado: o log mostra o comando de rollback. Dados corrompidos ou schema incompatível = restore (`backup-restore.md`, seção 4).

## 8. Configuração no GitHub (passo a passo)
Repo `feliperaac/cifrAI` > Settings.
1. **Actions > General > Fork pull request workflows from outside collaborators:** marque **Require approval for all outside collaborators** (a opção mais restritiva disponível) e deixe desmarcado "Send write tokens/secrets to workflows from pull requests". Em **Workflow permissions** escolha **Read repository contents and packages permissions** e deixe desmarcado "Allow GitHub Actions to create and approve pull requests".
2. **Actions > General > Actions permissions:** "Allow ... and select non-GitHub actions" com `actions/*` e `docker/*`; mantenha as actions fixadas por SHA como no `ci.yml`.
3. **Environments > New environment** `production`:
   - **Required reviewers:** você mesmo. Desmarque **Prevent self-review** (senão, sendo o único usuário e quem dispara, você não consegue aprovar).
   - **Deployment branches and tags:** *Selected branches and tags* > adicione a regra `main` (só `main` pode usar este environment).
   - **Allow administrators to bypass:** desmarque se a opção existir.
   - (opcional) **Environment variables:** `DEPLOY_SMOKE_HOST` e `DEPLOY_SMOKE_PORT` (padrões no workflow: `cifrai.feliperalab.com` e `8443`). Não há secrets: o login no GHCR usa o `GITHUB_TOKEN` efêmero.
4. **Branches > Branch protection** (ou Rulesets) para `main`: exigir PR + status checks do CI (`validate`, `db`, `images`), bloquear force push. Assim só código revisado e com CI verde chega à `main` (e portanto ao runner).
5. **Settings > Collaborators:** ninguém com permissão de escrita além de você; sem deploy keys/tokens extras.
6. **Runner token:** Settings > Actions > Runners > **New self-hosted runner** (Linux/x64): copie só o `--token` do passo "Configure" (válido ~1 h, uso único) e use na seção 4. Não o cole em chat, issue ou arquivo.
7. **Packages:** em `cifrai-api` e `cifrai-web` (perfil > Packages > Package settings), confirme **Manage Actions access** com o repositório `cifrAI` com acesso de leitura; se o pacote for público, o pull funciona sem login.
8. Conferir os labels: no runner `cifrai-prod-vm` devem aparecer `self-hosted`, `Linux`, `X64`, `cifrai-prod`.
Limite conhecido: personal repos não têm "runner groups"; a proteção é o label exclusivo + `workflow_dispatch` + environment + sem colaboradores.

## 9. Checklist de verificação
```
# na VM (como ghrunner)
docker compose -f compose.yaml -f compose.prod.yaml ps                       # IMAGE_TAG=<current> exportado; postgres/api/web/proxy healthy, sem 5432/3000/5173 publicadas
sudo ss -tlnp | grep -E ':(8088|8443|5432|3000|5173)\b'                      # só 8088 e 8443
curl -ksS --resolve cifrai.feliperalab.com:8443:127.0.0.1 https://cifrai.feliperalab.com:8443/api/ready   # {"status":"ready"}
curl -ksSI --resolve cifrai.feliperalab.com:8443:127.0.0.1 https://cifrai.feliperalab.com:8443/ | head -20   # 200, CSP/HSTS
cat ~/.local/state/cifrai/cifrai-prod.tags                                  # current=git-<sha>
docker ps --format '{{.Names}} {{.Image}}'                                  # imagens @ ghcr.io/feliperaac/..., tag git-<sha>
ls -l /var/backups/cifrai ; systemctl list-timers cifrai-backup.timer
stat -c '%a %U' /opt/cifrai/.env                                            # 600 ghrunner
# da borda (192.168.20.203)
curl -ksS https://192.168.20.231:8443/api/ready -H 'Host: cifrai.feliperalab.com'
# de fora (internet)
curl -sS https://cifrai.feliperalab.com/api/ready                            # pelo Cloudflare (Access, se configurado, pode pedir login)
# de outra máquina da LAN que não é a borda
curl -k -m 5 https://192.168.20.231:8443/api/ready                           # deve falhar
```
Também: `ssh` de fora da LAN deve falhar; `sudo -l -U ghrunner` sem sudo; runner Idle; um backup manual com arquivo `.age` presente no destino remoto; restore de teste mensal (`backup-agendado.md`, seção 4).
