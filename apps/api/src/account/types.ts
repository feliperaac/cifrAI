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
}

/** Lado do back-office (papel `cifrai_backoffice`): execucao das exclusoes vencidas (V016). */
export interface DeletionExecutionStore {
  /** Ids com `deletion_scheduled_for <= now()` (mais antigos primeiro). */
  listDue(limit: number): Promise<string[]>;
  /** `bo_execute_deletion`: ledger + anonimizacao + DELETE em cascata, numa transacao. */
  execute(
    userId: string,
    userHmac: Buffer,
    keyVersion: number,
    requestId: string,
  ): Promise<{ ok: true } | { ok: false; code: string }>;
}
