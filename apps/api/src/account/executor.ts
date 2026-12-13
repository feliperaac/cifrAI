import { createHmac, randomUUID } from 'node:crypto';
import type { DeletionExecutionStore } from './types.js';

export interface DeletionHmacKey {
  /** Segredo rotacionavel (>= 32 bytes). Nunca entra no banco nem nos logs. */
  secret: Buffer;
  /** Versao da chave; vai para `deletion_ledger.hmac_key_version` (smallint). */
  version: number;
}

/** HMAC-SHA256 do uuid em minusculas: o que o ledger guarda no lugar do `user_id` (ADR-0007, decisao 4). */
export function deletionHmac(userId: string, key: DeletionHmacKey): Buffer {
  return createHmac('sha256', key.secret).update(userId.toLowerCase()).digest();
}

export interface DeletionRunSummary {
  due: number;
  executed: number;
  /** Recusas esperadas do banco (`NOT_DUE`, `USER_NOT_FOUND`): ja auditadas, nao sao erro. */
  denied: number;
  /** Falhas inesperadas (banco fora, etc.); a conta continua agendada e a proxima rodada tenta de novo. */
  failed: number;
}

export interface DeletionExecutorLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

const MIN_KEY_BYTES = 32;

/**
 * Executa as exclusoes vencidas (janela de 7 dias ou "excluir agora"). Roda no processo do back-office, que tem a
 * credencial `cifrai_backoffice` e o segredo do HMAC; a API publica nunca executa (ADR-0007, decisao 2).
 * Idempotente: rodar de novo nao faz nada, a conta ja nao existe. Chamada prevista (F1-26.6): agendador do admin e
 * CLI `reapply-deletions`/`run-deletions`; com "excluir agora" o apagamento acontece na proxima rodada.
 */
export class AccountDeletionExecutor {
  constructor(
    private readonly store: DeletionExecutionStore,
    private readonly key: DeletionHmacKey,
    private readonly logger?: DeletionExecutorLogger,
  ) {
    if (key.secret.length < MIN_KEY_BYTES)
      throw new Error('segredo do HMAC de exclusao curto demais');
    if (!Number.isInteger(key.version) || key.version < 1 || key.version > 32767) {
      throw new Error('versao do HMAC de exclusao invalida');
    }
  }

  async runDue(limit = 50): Promise<DeletionRunSummary> {
    const ids = await this.store.listDue(limit);
    const summary: DeletionRunSummary = { due: ids.length, executed: 0, denied: 0, failed: 0 };
    for (const id of ids) {
      try {
        const r = await this.store.execute(
          id,
          deletionHmac(id, this.key),
          this.key.version,
          `deletion-${randomUUID()}`,
        );
        if (r.ok) summary.executed += 1;
        else summary.denied += 1;
      } catch (err) {
        summary.failed += 1;
        // Sem id do usuario nem mensagem do banco: so a classe do erro.
        this.logger?.warn({ code: (err as { code?: unknown }).code }, 'deletion.execute.failed');
      }
    }
    return summary;
  }
}
