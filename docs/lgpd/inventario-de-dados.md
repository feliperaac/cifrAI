# Inventário de dados pessoais (LGPD art. 37)

> Levantado em 2026-12-13 (VL-0098) a partir de `db/migrations` (V001..V024), das rotas da API (`apps/api/src/routes`, `/admin-api`) e do front (`apps/web/src`). Atualize a cada migração ou rota que toque dado pessoal.
> **[DECISÃO]** marca o que depende do usuário (controlador) ou de parecer jurídico. Nada aqui é parecer jurídico.

## Papéis

- **Controlador:** o responsável pelo CifrAI (pessoa física hoje). **[DECISÃO]** nome/CNPJ ou CPF a publicar e e-mail de contato.
- **Encarregado (DPO):** **[DECISÃO]** indicar o canal. Agente de pequeno porte pode dispensar a indicação formal (Resolução CD/ANPD nº 2/2022, art. 11), mas precisa manter um canal de comunicação com o titular.
- **Operadores e terceiros:** ver `operadores-e-transferencia.md`.

## Dados no servidor (PostgreSQL)

| Dado | Tabela/coluna | Finalidade | Base legal (proposta) | Quem acessa | Retenção / descarte |
|---|---|---|---|---|---|
| E-mail | `users.email` | Login, identificação, recuperação | Execução de contrato (art. 7º, V) | API (`cifrai_app`); admin vê mascarado na lista e completo no detalhe (auditado `admin.read`) | Até a exclusão da conta (7 dias após o pedido, ou imediata pelo admin) |
| Hash de senha (argon2) | `users.password_hash` | Autenticação | Execução de contrato | Só a API | Idem |
| Identificador Google (`sub`) | `users.google_sub` | Login com Google | Execução de contrato | Só a API | Idem |
| Nome de exibição (opcional) | `users.display_name` | Personalização | Execução de contrato | API; admin | Idem |
| Data de nascimento | `users.birth_date` | Verificar idade mínima (13) e necessidade de autorização do responsável | Cumprimento de obrigação legal/proteção de menores (art. 7º, II; art. 14) **[DECISÃO jurídica]** | API; admin | Idem. Menor de 13: nada é gravado (ADR-0006) |
| Autorização do responsável (instante) | `users.guardian_consent_at` | Prova da autorização declarada (13 a 17 anos) | Art. 14 | API; admin | Idem |
| Fuso horário | `users.timezone` | Streak e meta diária no dia local | Execução de contrato | API | Idem |
| Estado da conta | `users.disabled_at`, `deletion_scheduled_for` | Desativação e janela de exclusão | Execução de contrato / exercício regular de direitos | API; admin | Idem |
| Sessões (hash do token, datas) | `sessions` | Manter o login | Execução de contrato | API | Expiradas/revogadas apagadas no login do mesmo usuário (`auth-repository.ts`); **lacuna:** sem job global (F5-06) |
| Progresso, eventos, XP, revisão | `progress_events`, `user_progress_state`, `daily_activity`, `lesson_progress`, `review_cards`, `sync_devices`, `guest_claims` | Funcionalidade principal (aprender) | Execução de contrato | API; admin (agregados e reset auditado) | Até a exclusão da conta. Reset pelo admin: cópia em `progress_events_archive` por 30 dias |
| Eventos de autenticação (IP, user agent, motivo) | `user_auth_events` | Segurança: detectar força bruta e abuso | Legítimo interesse (art. 7º, IX) / segurança (art. 46) | API grava; titular lê o próprio histórico (export: IP truncado /24 ou /48, UA 80 caracteres, até 200 linhas; V025); admin lê (auditado). Também registra `account_export` e `profile_update` | 90 dias (`bo_purge_expired_logs`). Falha com e-mail desconhecido grava `user_id` NULL, nunca o e-mail |
| Lotes de sync (IP, user agent) | `sync_batches` | Diagnóstico e abuso do sync | Legítimo interesse | API; titular lê o próprio resumo no export (data, contagens, IP truncado); admin | IP/UA anonimizados após 90 dias; linha apagada após 365 dias |
| Livro de exclusões | `deletion_ledger` | Provar que a exclusão foi executada sem guardar quem era | Exercício regular de direitos / obrigação legal | Back-office | Só HMAC-SHA256 do `user_id` (chave fora do banco, rotacionável); sem e-mail. **[DECISÃO]** prazo (hoje indefinido) |
| Conta de administrador (e-mail, hash, TOTP cifrado) | `admin_accounts`, `admin_sessions` | Acesso ao back-office | Legítimo interesse / segurança | Back-office | Sessões apagadas 30 dias após expirar |
| Auditoria do admin (alvo, motivo, IP/UA do admin) | `admin_audit_log` | Trilha imutável de ações administrativas (encadeada por hash) | Legítimo interesse / prestação de contas (art. 6º, X) | Back-office (leitura sem IP/hash) | **[DECISÃO]** prazo; imutável por desenho. O `reason` é texto livre: a UI avisa para não escrever dado pessoal |

## Dados fora do banco

| Dado | Onde | Retenção |
|---|---|---|
| Logs da API (pino) | stdout do container, `json-file` 3×10 MB | Rotação por tamanho. Redigidos: `authorization`, `cookie`, `set-cookie`, senhas, tokens e `x-forwarded-for`; querystring removida (`log-serializers.ts`). O IP do cliente vai **truncado** (IPv4 /24 `203.0.113.x`, IPv6 /48; `truncateIp` em `log-serializers.ts`, H7), suficiente para correlacionar abuso por rede sem identificar a pessoa; precisa constar na política. Retenção: rotação por tamanho do Docker (3×10 MB, sem prazo em dias, **[DECISÃO]** `devops-infra` pode fixar `max-age`). O IP **completo** só existe em `user_auth_events` (apagado em 90 dias) e `sync_batches` (anonimizado em 90 dias), ambos por `bo_purge_expired_logs` (agendador, a cada 6 h por padrão); `admin_audit_log` guarda o IP do admin sem purga (imutável) |
| Logs do Caddy | stdout do proxy (sem `log` habilitado no Caddyfile: só erros) | Rotação por tamanho |
| Backups (dump cifrado com `age`) | VM e cópia fora da VM (`backup.sh`) | 14 dias (`BACKUP_KEEP_DAYS`). Conta excluída some dos backups em até 14 dias: dizer isso na política. **[DECISÃO]** destino offsite e sua jurisdição |

## Dados só no aparelho (nunca enviados)

| Dado | Onde | Observação |
|---|---|---|
| Progresso de convidado e fila de sync | IndexedDB (`apps/web/src/sync/storage.ts`) | Enviado só após login (fusão do convidado, ADR-0002) |
| Preferências (tema, sons, instrumento, referência A4) | `localStorage` | Não pessoais |
| **Áudio do microfone** | Memória do AudioWorklet | Ver seção abaixo |

## Microfone: verificação técnica (2026-12-13)

O áudio é processado só no dispositivo e não é gravado:

- `apps/web/src/audio/tuner/micCapture.ts`: `getUserMedia` só quando o usuário abre o afinador; `stop()` chama `track.stop()` em todas as trilhas e fecha o `AudioContext`.
- `tunerProcessor.worklet.ts`: o worklet envia ao thread principal apenas `{ type: 'pitch', ...resultado }` (frequência e clareza), nunca amostras.
- Em `apps/web/src/audio` e `apps/web/src/tuner` não há `fetch`, `XMLHttpRequest`, `sendBeacon`, `WebSocket`, `MediaRecorder` nem escrita em IndexedDB. O `localStorage` guarda só a referência A4 e o instrumento.
- O relatório de diagnóstico do afinador vai para a área de transferência só com o clique do usuário, com números (não áudio).
- Barreira extra no navegador: a CSP do web (`infra/caddy/Caddyfile.web`) limita `connect-src` a `'self'` e ao GIS. **Ressalva:** o stack atual roda o Vite de desenvolvimento, que não aplica essa CSP (ver `docs/seguranca/hardening-2026-12-13.md`, achado H1).
- `Permissions-Policy: microphone=(self)`: nenhum iframe de terceiro (inclusive o do Google) pode pedir o microfone.

Para regressão: qualquer PR que adicione rede ou persistência em `apps/web/src/audio` ou `apps/web/src/tuner` precisa atualizar esta seção e passar pelo `security-reviewer`.
