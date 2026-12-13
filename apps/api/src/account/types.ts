import type { AccountExport, ProfileUpdateRequest } from '@cifrai/shared';
import type { UserRecord } from '../auth/types.js';

/** Recusa do banco (V024): a chave HMAC difere da impressao ja registrada para a versao. Falha de configuracao, nao se repete. */
export const KEY_MISMATCH = 'key_mismatch';

export type CancelDeletionResult = 'cancelled' | 'not_pending' | 'not_cancellable';

export interface ScheduledDeletion {
  scheduledFor: Date;
  /** true quando outra requisicao (ou um pedido anterior) ja havia agendado: a chamada e idempotente. */
  alreadyScheduled: boolean;
}

/**
 * Acesso a dados da exclusao de conta pelo titular, com o papel `cifrai_app` (sem funcoes bo_*; ADR-0007).
 * O relogio vem do chamador para o CHECK `disabled_at = deletion_requested_at` valer como marca de "fui eu que desativei".
 */
export interface AccountStore {
  /**
   * Na mesma transacao: desativa a conta, grava `deletion_*` (source `self`) e revoga todas as sessoes.
   * `null` se a conta nao existe mais. Ja agendada: devolve a data existente (sem alterar nada).
   */
  scheduleDeletion(
    userId: string,
    now: Date,
    scheduledFor: Date,
  ): Promise<ScheduledDeletion | null>;
  /** So cancela o que foi pedido pelo proprio titular e ainda esta dentro da janela (`scheduled_for > now`). */
  cancelDeletion(userId: string, now: Date): Promise<CancelDeletionResult>;
  /** Aplica so os campos presentes; `null` se a conta nao existe mais. Nunca toca e-mail, nascimento nem credenciais. */
  updateProfile(userId: string, patch: ProfileUpdateRequest, now: Date): Promise<UserRecord | null>;
  /** Dados do proprio titular (`WHERE user_id = $1`), sem o bloco `profile` (vem do UserRecord) nem `format`/`exportedAt`. */
  exportData(
    userId: string,
  ): Promise<Pick<AccountExport, 'progress' | 'sessions' | 'authEvents' | 'syncBatches'>>;
}

/** Lado do agendador (papel `cifrai_scheduler`, V022): lista e execucao das exclusoes vencidas. */
export interface DeletionExecutionStore {
  /** `bo_list_due_deletions`: ids com `deletion_scheduled_for <= now()` (mais antigos primeiro; limite 1..500). */
  listDue(limit: number): Promise<string[]>;
  /** `bo_execute_deletion`: o BANCO calcula o HMAC (recebe a chave, N2); ledger + anonimizacao + DELETE, numa transacao. */
  execute(
    userId: string,
    keyVersion: number,
    hmacKey: Buffer,
    requestId: string,
  ): Promise<{ ok: true } | { ok: false; code: string }>;
}
