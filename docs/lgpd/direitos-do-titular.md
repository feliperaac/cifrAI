# Direitos do titular (LGPD art. 18): o que existe e o que falta

> VL-0098 (2026-12-13). Prazo de resposta a pedidos: até 15 dias para a declaração completa (art. 19, II).

| Direito | Como é atendido hoje | Lacuna / dono sugerido |
|---|---|---|
| Confirmação e acesso (I, II) | `GET /v1/auth/me` (perfil) e `GET /v1/progress`; no app, tela de perfil | `GET /v1/account/export` (JSON: perfil, progresso, eventos de sync, dispositivos, sessões resumidas, `authEvents` e `syncBatches` dos últimos registros (até 200 cada); sem hash/token; IP só truncado /24 (IPv4) ou /48 (IPv6) e user agent resumido a 80 caracteres, via funções `app_account_auth_activity`/`app_account_sync_activity`, V025). Cada export é auditado (`account_export` em `user_auth_events`, IP completo, expurgo em 90 dias) |
| Correção (III) | `PATCH /v1/account/profile` (nome, fuso, idioma, canhoto) | E-mail (reconfirmação) e data de nascimento (regra de idade) seguem por pedido ao controlador e ajuste pelo admin (auditado). Auditoria da correção: `profile_update` em `user_auth_events` (só origem; sem campos nem valores) e log estruturado |
| Anonimização, bloqueio, eliminação (IV, VI) | `POST/DELETE /v1/account/deletion` com reautenticação: conta desativada na hora, sessões revogadas, exclusão efetiva após 7 dias (arrependimento) pelo agendador (`bo_execute_deletion`); IP/UA dos logs anonimizados; `deletion_ledger` guarda só HMAC. Admin pode excluir de imediato (auditado) | Backups mantêm a conta por até 14 dias (rotação): informar na política. Logs do container (IP) não são apagados por conta, só pela rotação |
| Portabilidade (V) | `GET /v1/account/export` (JSON `cifrai.export.v1`, 5/h por usuário) | Regulamentação da ANPD ainda pendente: **[DECISÃO]** prioridade |
| Informação sobre compartilhamento (VII) | Nenhuma tela | Política de privacidade (rascunho pronto) |
| Revogação do consentimento (IX) | Microfone: o usuário nega/revoga no navegador; o afinador para as trilhas ao sair. Autorização do responsável (13 a 17): sem fluxo de revogação | Fluxo para o responsável pedir exclusão: por e-mail ao controlador **[DECISÃO]** |
| Oposição / revisão de decisão automatizada (art. 20) | Não há decisão automatizada com efeito relevante (XP/streak não afetam direitos) | — |

## Menores de idade
- Idade mínima 13 anos (servidor), 13 a 17 com autorização **autodeclarada** do responsável (`guardian_consent_at`); menor de 13: nada gravado (ADR-0006).
- **[DECISÃO jurídica]** A autodeclaração não verifica o responsável. Avaliar art. 14 (melhor interesse; Enunciado CD/ANPD nº 1/2023) e a Lei 15.211/2025 (ECA Digital), que traz deveres para serviços digitais acessados por crianças e adolescentes (verificação de idade, supervisão parental, padrões de privacidade por padrão). O produto (curso de violão, sem rede social, sem anúncios, sem perfilamento) reduz o risco, mas o enquadramento precisa de parecer.
