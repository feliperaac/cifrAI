# Runbook: backup agendado (systemd)

Units em `infra/systemd/`: `cifrai-backup.service` (roda `infra/scripts/backup.sh`), `cifrai-backup.timer` (diário),
`cifrai-backup-failed.service` (alerta em falha) e o modelo `backup.env.example`. Procedimento do backup em si: `backup-restore.md`.

- **Horário:** `08:15 UTC` = **03:15 America/Rio_Branco** (UTC-5, sem horário de verão). Fixo em UTC para não depender do fuso da VM. `Persistent=true`: se a VM estava desligada, roda ao ligar.
- **Criptografia obrigatória** (`BACKUP_REQUIRE_ENCRYPTION=1` no unit): sem `BACKUP_AGE_RECIPIENT` o backup falha.
- **Alerta mínimo:** falha do backup (inclusive do upload, `exit != 0`) dispara `OnFailure=cifrai-backup-failed.service`, que grava uma linha `crit` no journal.
  Ver: `journalctl -t cifrai-backup -p crit`, `systemctl --failed`, `systemctl list-timers cifrai-backup.timer`. Não há e-mail nem webhook.

## 1. Gerar o par age FORA da VM
```
# no seu notebook/estação, nunca na VM:
age-keygen -o cifrai-backup.key && chmod 600 cifrai-backup.key     # PRIVADA: cofre de senhas; sem ela o backup é irrecuperável
age-keygen -y cifrai-backup.key                                    # age1...: só esta (pública) vai para a VM
```

## 2. Instalar na VM (uma vez; root)
```
useradd --system --home-dir /var/lib/cifrai --shell /usr/sbin/nologin cifrai
usermod -aG docker cifrai                  # atenção: acesso ao docker equivale a root; o usuário não tem shell
apt install age                            # só o binário
install -d -m 0750 -o root -g cifrai /etc/cifrai
install -m 0640 -o root -g cifrai /opt/cifrai/infra/systemd/backup.env.example /etc/cifrai/backup.env
$EDITOR /etc/cifrai/backup.env             # BACKUP_AGE_RECIPIENT=age1... e BACKUP_UPLOAD_CMD (um dos exemplos)
chown cifrai:cifrai /opt/cifrai/.env && chmod 600 /opt/cifrai/.env   # o compose lê o .env ao rodar `exec`
cp /opt/cifrai/infra/systemd/cifrai-backup{.service,.timer} /opt/cifrai/infra/systemd/cifrai-backup-failed.service /etc/systemd/system/
systemd-analyze verify /etc/systemd/system/cifrai-backup.{service,timer}
systemctl daemon-reload && systemctl enable --now cifrai-backup.timer
```
Credenciais do destino (rclone.conf, chave ssh, `~/.aws`) ficam no home do usuário `cifrai` (`/var/lib/cifrai`, 700), nunca no `backup.env`.
Não apague `/var/lib/cifrai`: ali ficam os dumps locais (`backups/`, retenção `BACKUP_KEEP_DAYS`).

## 3. Verificar
```
systemctl start cifrai-backup.service      # execução manual (oneshot)
journalctl -u cifrai-backup.service -n 50  # termina com o caminho do .age; sem "BACKUP_UPLOAD_CMD nao definido" se o upload estiver configurado
ls -l /var/lib/cifrai/backups/             # .age (600) e .sha256
# confira no destino remoto que o .age chegou e que `sha256sum -c` confere com o .sha256
systemctl list-timers cifrai-backup.timer  # próximo disparo 08:15 UTC
```
Teste o alerta uma vez: `BACKUP_UPLOAD_CMD='exit 1'` no `backup.env`, `systemctl start cifrai-backup.service` e confira `journalctl -t cifrai-backup -p crit`; depois restaure o valor.

## 4. Teste periódico de restore (com a chave privada, fora da VM)
Cadência sugerida: **mensal** (e após qualquer mudança no `backup.sh`, no schema grande ou na troca de destino); **trimestral** um teste de ponta a ponta
baixando o `.age` do **destino remoto** (não do disco da VM). Em uma máquina com a chave privada, o repositório e Docker:
```
BACKUP_AGE_IDENTITY=~/cifrai-backup.key infra/scripts/restore.sh cifrai-<UTC>.dump.age     # Postgres descartável (ver backup-restore.md, secao 3)
```
Critérios: `SHA-256 confere`, `restore concluido`, contagens por tabela coerentes com a produção. Registre data e resultado.

## 5. Rotação de chave e desligamento
Trocar a chave: gerar novo par fora da VM, atualizar `BACKUP_AGE_RECIPIENT`; guarde a chave antiga enquanto houver dumps cifrados com ela.
Desativar: `systemctl disable --now cifrai-backup.timer`.

## O que foi testado e o que NÃO foi
Testado (`infra/scripts/test-deploy.sh`, etapa 9): `systemd-analyze verify` nos 3 units (com `/opt/cifrai` trocado pelo checkout e sem o grupo `docker`);
`backup.sh` com o ambiente mínimo do unit (`env -i`) e `BACKUP_UPLOAD_CMD` simulado por `cp`; `exit != 0` quando o upload falha; falha sem `BACKUP_AGE_RECIPIENT`.
**Não testado:** execução real pelo systemd/timer (não há VM de produção; o hardening do unit só passou no `verify`, não rodou de verdade, então ajuste
`ReadWritePaths`/`ProtectHome` se o primeiro `systemctl start` acusar permissão); disparo do `OnFailure=` real; destino remoto real (rclone/rsync/s3);
usuário `cifrai` no grupo `docker`; `age` instalado via apt (no teste foi um shim em container); restore de dump de produção.
