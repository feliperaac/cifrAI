import { serializeError } from '../log-serializers.js';
import type { ActivityLog } from './types.js';

export interface WarnLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

/**
 * Fail-open: erro ao gravar o evento vira log de aplicacao (sem IP, UA, e-mail nem payload) e o fluxo segue.
 * Decisao (ADR-0007 §5): o log de atividade e telemetria; perder uma linha e melhor que impedir um login ou
 * um sync (e uma falha do banco aqui nao pode virar canal para bloquear contas).
 */
export function createSafeActivityLog(inner: ActivityLog, logger: WarnLogger): ActivityLog {
  return {
    async recordAuthEvent(event) {
      try {
        await inner.recordAuthEvent(event);
      } catch (err) {
        logger.warn(
          { err: serializeError(err), eventType: event.type },
          'activity.auth_event.failed',
        );
      }
    },
    async recordSyncBatch(batch) {
      try {
        await inner.recordSyncBatch(batch);
      } catch (err) {
        logger.warn({ err: serializeError(err) }, 'activity.sync_batch.failed');
      }
    },
  };
}
