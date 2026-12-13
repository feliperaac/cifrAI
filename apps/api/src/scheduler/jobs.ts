import { randomUUID } from 'node:crypto';
import type { AccountDeletionExecutor } from '../account/executor.js';
import { KEY_MISMATCH } from '../account/types.js';
import type { SchedulerJob } from './scheduler.js';

export interface LogPurger {
  purgeExpiredLogs(requestId: string): Promise<Record<string, number>>;
}

export interface OverdueAlertLogger {
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface DeletionsJobOptions {
  logger?: OverdueAlertLogger;
  /** Idade (ms) a partir da qual uma exclusao vencida e alertada (N3). Padrao 24 h. */
  overdueAfterMs?: number;
  /** Intervalo minimo entre alertas repetidos (ms). Padrao 1 h. */
  alertEveryMs?: number;
  now?: () => number;
}

export const OVERDUE_ALERT_AFTER_MS = 24 * 60 * 60 * 1000;
const ALERT_EVERY_MS = 60 * 60 * 1000;

/**
 * Roda `runDue()`; 50 por rodada. Se sobrar vencida, a proxima rodada continua (cadencia curta).
 *
 * Alerta N3 (log `error`, sem PII: so contagem e idade em horas): o papel `cifrai_scheduler` nao le datas, entao o job guarda
 * em memoria QUANDO viu cada id vencido pela primeira vez; id ainda vencido depois de 24 h => `deletion.overdue`. Tambem alerta
 * (`deletion.executor.stalled`) se a rodada falha sem sucesso ha mais de 24 h (ex.: 42501 apos mudar privilegios). Limite: a
 * memoria zera no restart (o relogio recomeca) e so enxerga os ids da primeira pagina (50) de cada rodada.
 */
export function deletionsJob(
  executor: AccountDeletionExecutor,
  intervalMs: number,
  opts: DeletionsJobOptions = {},
): SchedulerJob {
  const now = opts.now ?? Date.now;
  const overdueAfter = opts.overdueAfterMs ?? OVERDUE_ALERT_AFTER_MS;
  const alertEvery = opts.alertEveryMs ?? ALERT_EVERY_MS;
  const firstSeen = new Map<string, number>();
  let lastOk = now();
  let lastAlert = -Infinity;
  // Chave HMAC recusada pelo banco: configuracao errada nao se corrige sozinha; suspende ate reiniciar com a chave certa.
  let keyMismatch = false;

  const throttled = (fn: () => void): void => {
    const t = now();
    if (t - lastAlert < alertEvery) return;
    lastAlert = t;
    fn();
  };

  return {
    name: 'deletions',
    intervalMs,
    async run() {
      if (keyMismatch) {
        throttled(() => opts.logger?.error({ code: KEY_MISMATCH }, 'deletion.hmac_key_mismatch'));
        return { due: 0, executed: 0, denied: 0, failed: 0, overdue: 0, suspended: 1 };
      }
      let s;
      try {
        s = await executor.runDue();
      } catch (err) {
        if (now() - lastOk >= overdueAfter) {
          throttled(() =>
            opts.logger?.error(
              {
                code: (err as { code?: unknown } | null)?.code,
                hours: Math.floor((now() - lastOk) / 3_600_000),
              },
              'deletion.executor.stalled',
            ),
          );
        }
        throw err;
      }
      lastOk = now();
      if (s.keyMismatch) {
        keyMismatch = true;
        lastAlert = -Infinity;
        throttled(() => opts.logger?.error({ code: KEY_MISMATCH }, 'deletion.hmac_key_mismatch'));
      }
      const t = now();
      const still = new Set(s.dueIds);
      for (const id of firstSeen.keys()) if (!still.has(id)) firstSeen.delete(id);
      for (const id of still) if (!firstSeen.has(id)) firstSeen.set(id, t);
      const ages = [...firstSeen.values()].map((at) => t - at).filter((age) => age >= overdueAfter);
      if (ages.length > 0) {
        throttled(() =>
          opts.logger?.error(
            { overdue: ages.length, oldestHours: Math.floor(Math.max(...ages) / 3_600_000) },
            'deletion.overdue',
          ),
        );
      }
      return {
        due: s.due,
        executed: s.executed,
        denied: s.denied,
        failed: s.failed,
        overdue: ages.length,
        ...(s.keyMismatch ? { keyMismatch: 1 } : {}),
      };
    },
  };
}

export function purgeJob(purger: LogPurger, intervalMs: number): SchedulerJob {
  return {
    name: 'purge_logs',
    intervalMs,
    run: () => purger.purgeExpiredLogs(`sched-${randomUUID()}`),
  };
}
