import { describe, expect, it } from 'vitest';
import { AccountDeletionExecutor } from '../account/executor.js';
import type { DeletionExecutionStore } from '../account/types.js';
import { deletionsJob, purgeJob } from './jobs.js';

describe('jobs do agendador', () => {
  it('deletionsJob devolve so contagens do runDue', async () => {
    const store: DeletionExecutionStore = {
      listDue: async () => ['a', 'b'],
      execute: async (id) => (id === 'a' ? { ok: true } : { ok: false, code: 'NOT_DUE' }),
    };
    const ex = new AccountDeletionExecutor(store, { secret: Buffer.alloc(32, 1), version: 1 });
    const job = deletionsJob(ex, 60_000);
    expect(job.name).toBe('deletions');
    expect(await job.run()).toEqual({ due: 2, executed: 1, denied: 1, failed: 0 });
  });

  it('purgeJob chama a purga com um request id de agendador', async () => {
    const ids: string[] = [];
    const job = purgeJob(
      {
        purgeExpiredLogs: async (id) => {
          ids.push(id);
          return { resets_purged: 3 };
        },
      },
      1000,
    );
    expect(await job.run()).toEqual({ resets_purged: 3 });
    expect(ids[0]).toMatch(/^sched-[0-9a-f-]{36}$/);
  });
});
