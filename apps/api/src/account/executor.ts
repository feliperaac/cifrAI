import { createHmac, randomUUID } from 'node:crypto';
import { KEY_MISMATCH, type DeletionExecutionStore } from './types.js';

export interface DeletionHmacKey {
  /** Segredo rotacionavel (>= 32 bytes). Vai ao banco so como parametro ligado de `bo_execute_deletion`; nunca nos logs. */
  secret: Buffer;
  /** Versao da chave; vai para `deletion_ledger.hmac_key_version` (smallint). */
  version: number;
}

/** HMAC-SHA256 do uuid em minusculas: o que o ledger guarda no lugar do `user_id` (ADR-0007, decisao 4). So CLI/testes: a gravacao e no banco. */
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
  /** true se o banco recusou a chave (`key_mismatch`, V024): a rodada para na hora; falha de configuracao. */
  keyMismatch: boolean;
  /** Ids listados como vencidos nesta rodada (so uuid; usado pelo alerta de atraso, nunca vai para log). */
  dueIds: string[];
}

export interface DeletionExecutorLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

const MIN_KEY_BYTES = 32;

/**
 * Executa as exclusoes vencidas (janela de 7 dias ou "excluir agora"). Roda no agendador, com a credencial minima
 * `cifrai_scheduler` e o segredo do HMAC (V022); nenhuma rota HTTP executa (ADR-0007, decisao 2).
 * Idempotente: rodar de novo nao faz nada, a conta ja nao existe. Chamada: agendador in-process e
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
    const summary: DeletionRunSummary = {
      due: ids.length,
      executed: 0,
      denied: 0,
      failed: 0,
      keyMismatch: false,
      dueIds: ids,
    };
    for (const id of ids) {
      try {
        // O banco calcula o HMAC com a chave (N2): o chamador nao consegue gravar um HMAC que nao seja do user_id.
        const r = await this.store.execute(
          id,
          this.key.version,
          this.key.secret,
          `deletion-${randomUUID()}`,
        );
        if (r.ok) summary.executed += 1;
        else if (r.code === KEY_MISMATCH) {
          // Todas as proximas teriam a mesma recusa (e cada uma gera auditoria): para aqui.
          summary.keyMismatch = true;
          summary.denied += 1;
          break;
        } else summary.denied += 1;
      } catch (err) {
        summary.failed += 1;
        // Sem id do usuario nem mensagem do banco: so a classe do erro.
        this.logger?.warn({ code: (err as { code?: unknown }).code }, 'deletion.execute.failed');
      }
    }
    return summary;
  }
}
