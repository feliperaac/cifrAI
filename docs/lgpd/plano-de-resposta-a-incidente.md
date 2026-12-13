# Plano de resposta a incidente de segurança com dados pessoais

> VL-0098 (2026-12-13). Base: LGPD art. 48 e Resolução CD/ANPD nº 15/2024 (comunicação de incidente: **3 dias úteis** a partir do conhecimento de que o incidente afetou dados pessoais e pode gerar risco ou dano relevante; agente de pequeno porte tem prazo em dobro, conforme a Resolução CD/ANPD nº 2/2022, **confirmar com jurídico**). **[DECISÃO]** = definir.

## Papéis
- **Responsável pela resposta:** [controlador]. **Contato técnico:** [o mesmo, hoje]. **Canal com titulares:** [e-mail de privacidade].

## Fases

1. **Detectar e registrar (hora 0).** Abrir um registro (data/hora, quem detectou, o que se sabe). Fontes: alertas `deletion.overdue`/`deletion.executor.stalled`, falha de `verify-audit`/âncora do backup, picos de `login_failed`, aviso da Cloudflare/GitHub (secret scanning), relato de usuário.
2. **Conter (primeiras horas).**
   - Credencial vazada: trocar o segredo afetado (`SESSION_SECRET` com `SESSION_SECRET_PREVIOUS`, senhas dos papéis do Postgres, `ADMIN_*`, `DELETION_HMAC_KEY` com nova versão, chave da conta Cloudflare/Google) e redeploy por `deploy.sh`.
   - Sessões: revogar todas (`DELETE FROM sessions` via papel apropriado ou ação do admin) se houver suspeita de roubo de cookie.
   - Admin: desligar `ADMIN_ENABLED` e bloquear a aplicação no Cloudflare Access.
   - Preservar evidência antes de mudar: `docker compose logs` do período, dump cifrado, `admin_audit_log` (verificar a cadeia com `verify-audit`).
3. **Avaliar (até 48 h).** Quais dados (ver `inventario-de-dados.md`), quantos titulares, se há menores, se os dados estavam cifrados (backups `age`), probabilidade de uso indevido. Decidir se há **risco ou dano relevante** (dados de menores, credenciais e dado em larga escala pesam a favor de comunicar).
4. **Comunicar.**
   - **ANPD:** formulário de comunicação de incidente no site da ANPD, no prazo acima, com: descrição, natureza e categoria dos dados, número de titulares, medidas técnicas de proteção, riscos, motivo de eventual atraso, medidas para reverter ou mitigar, contato do controlador. Complementar em até 20 dias úteis se faltar informação.
   - **Titulares:** mesmo prazo, linguagem simples, por e-mail cadastrado e aviso no app: o que aconteceu, quais dados, o que fizemos, o que a pessoa deve fazer (trocar senha, atenção a phishing), contato.
   - **Menores (13 a 17):** escrever também pensando no responsável.
5. **Recuperar e aprender.** Corrigir a causa, restaurar de backup se necessário (`docs/runbooks/`), registrar no `validation_log.md` e em `docs/seguranca/`, e manter o registro do incidente por **no mínimo 5 anos** (Resolução 15/2024), mesmo os não comunicados.

## Modelo de registro
| Campo | Valor |
|---|---|
| Data/hora da ciência | |
| Descrição | |
| Dados e titulares afetados | |
| Risco relevante? Justificativa | |
| Comunicado à ANPD em / protocolo | |
| Comunicado aos titulares em / meio | |
| Medidas de contenção e correção | |

## Exercício
**[DECISÃO]** Simular um vazamento de `SESSION_SECRET` uma vez antes do lançamento (rotacionar e conferir que sessões antigas caem).
