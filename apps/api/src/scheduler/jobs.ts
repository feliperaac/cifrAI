import { randomUUID } from 'node:crypto';
import type { AccountDeletionExecutor } from '../account/executor.js';
import type { SchedulerJob } from './scheduler.js';

export interface LogPurger {
  purgeExpiredLogs(requestId: string): Promise<Record<string, number>>;
}

/** Roda `runDue()`; 50 por rodada. Se sobrar vencida, a proxima rodada continua (cadencia curta). */
export function deletionsJob(executor: AccountDeletionExecutor, intervalMs: number): SchedulerJob {
  return {
    name: 'deletions',
    intervalMs,
    async run() {
      const s = await executor.runDue();
      return { due: s.due, executed: s.executed, denied: s.denied, failed: s.failed };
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
