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
    expect(await job.run()).toEqual({ due: 2, executed: 1, denied: 1, failed: 0, overdue: 0 });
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

  describe('alerta de exclusao vencida ha mais de 24 h (N3)', () => {
    const H = 3_600_000;
    const stuck = (state: { fail: boolean }): DeletionExecutionStore => ({
      listDue: async () => {
        if (state.fail)
          throw Object.assign(new Error('permission denied for x'), { code: '42501' });
        return ['00000000-0000-4000-8000-000000000001'];
      },
      execute: async () => ({ ok: false, code: 'NOT_DUE' }),
    });
    const mk = (state: { fail: boolean }, t: { v: number }, errors: Record<string, unknown>[]) =>
      deletionsJob(
        new AccountDeletionExecutor(stuck(state), { secret: Buffer.alloc(32, 1), version: 1 }),
        60_000,
        { logger: { error: (o) => errors.push(o) }, now: () => t.v },
      );

    it('loga error sem id nem dado pessoal quando o mesmo id segue vencido apos 24 h, com limite de repeticao', async () => {
      const t = { v: 0 };
      const errors: Record<string, unknown>[] = [];
      const job = mk({ fail: false }, t, errors);
      await job.run();
      t.v = 23 * H;
      await job.run();
      expect(errors).toEqual([]);
      t.v = 25 * H;
      expect(await job.run()).toMatchObject({ overdue: 1 });
      expect(errors).toEqual([{ overdue: 1, oldestHours: 25 }]);
      t.v = 25 * H + 60_000;
      await job.run();
      expect(errors).toHaveLength(1); // throttle de 1 h
      t.v = 27 * H;
      await job.run();
      expect(errors).toHaveLength(2);
      expect(JSON.stringify(errors)).not.toMatch(/0000-4000/);
    });

    it('rodada que falha por mais de 24 h vira deletion.executor.stalled (so classe do erro)', async () => {
      const t = { v: 0 };
      const errors: Record<string, unknown>[] = [];
      const state = { fail: true };
      const logged: unknown[] = [];
      const job = deletionsJob(
        new AccountDeletionExecutor(stuck(state), { secret: Buffer.alloc(32, 1), version: 1 }),
        60_000,
        {
          logger: {
            error: (o, msg) => {
              errors.push(o);
              logged.push(msg);
            },
          },
          now: () => t.v,
        },
      );
      await expect(job.run()).rejects.toMatchObject({ code: '42501' });
      expect(errors).toEqual([]);
      t.v = 24 * H;
      await expect(job.run()).rejects.toMatchObject({ code: '42501' });
      expect(logged).toEqual(['deletion.executor.stalled']);
      expect(errors).toEqual([{ code: '42501', hours: 24 }]);
    });

    it('key_mismatch: alerta deletion.hmac_key_mismatch (so code), suspende o job e nao chama o banco de novo', async () => {
      let executes = 0;
      const errors: [Record<string, unknown>, string][] = [];
      const store: DeletionExecutionStore = {
        listDue: async () => ['a', 'b'],
        execute: async () => {
          executes += 1;
          return { ok: false, code: 'key_mismatch' };
        },
      };
      const t = { v: 0 };
      const job = deletionsJob(
        new AccountDeletionExecutor(store, { secret: Buffer.alloc(32, 1), version: 1 }),
        60_000,
        { logger: { error: (o, m) => errors.push([o, m]) }, now: () => t.v },
      );
      expect(await job.run()).toMatchObject({ keyMismatch: 1 });
      expect(executes).toBe(1);
      expect(errors).toEqual([[{ code: 'key_mismatch' }, 'deletion.hmac_key_mismatch']]);
      t.v = 2 * 3_600_000;
      expect(await job.run()).toMatchObject({ suspended: 1 });
      expect(executes).toBe(1);
      expect(errors).toHaveLength(2);
    });
  });
});
