import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scheduler, type JobLock, type SchedulerJob, type SchedulerLogger } from './scheduler.js';

const logs = () => {
  const infos: { obj: Record<string, unknown>; msg: string }[] = [];
  const warns: { obj: Record<string, unknown>; msg: string }[] = [];
  const logger: SchedulerLogger = {
    info: (obj, msg) => infos.push({ obj, msg }),
    warn: (obj, msg) => warns.push({ obj, msg }),
  };
  return { logger, infos, warns };
};
const alwaysLock: JobLock = async (_n, fn) => {
  await fn();
  return true;
};

describe('Scheduler', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('roda no atraso inicial e depois a cada intervalo, sem sobreposicao', async () => {
    const l = logs();
    let n = 0;
    const job: SchedulerJob = {
      name: 'j',
      intervalMs: 1000,
      initialDelayMs: 10,
      run: async () => ({ n: ++n }),
    };
    const s = new Scheduler([job], alwaysLock, l.logger);
    s.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(n).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(n).toBe(2);
    await s.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(n).toBe(2);
    expect(l.infos.some((i) => i.msg === 'scheduler.job.done' && i.obj.job === 'j')).toBe(true);
  });

  it('erro de uma execucao e registrado so com o codigo e a proxima ocorre', async () => {
    const l = logs();
    let n = 0;
    const job: SchedulerJob = {
      name: 'j',
      intervalMs: 100,
      initialDelayMs: 1,
      run: async () => {
        n += 1;
        if (n === 1)
          throw Object.assign(new Error('SELECT secreto do usuario x@y.z'), { code: '57014' });
        return {};
      },
    };
    const s = new Scheduler([job], alwaysLock, l.logger);
    s.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(l.warns).toEqual([{ obj: { job: 'j', code: '57014' }, msg: 'scheduler.job.failed' }]);
    expect(JSON.stringify(l.warns)).not.toContain('secreto');
    await vi.advanceTimersByTimeAsync(100);
    expect(n).toBe(2);
    await s.stop();
  });

  it('lock ocupado pula a execucao sem rodar a tarefa', async () => {
    const l = logs();
    const run = vi.fn(async () => ({}));
    const s = new Scheduler(
      [{ name: 'j', intervalMs: 50, initialDelayMs: 1, run }],
      async () => false,
      l.logger,
    );
    s.start();
    await vi.advanceTimersByTimeAsync(60);
    expect(run).not.toHaveBeenCalled();
    expect(l.infos.some((i) => i.msg === 'scheduler.job.skipped_locked')).toBe(true);
    await s.stop();
  });

  it('stop() espera a execucao em andamento e nao agenda mais', async () => {
    const l = logs();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let finished = false;
    const job: SchedulerJob = {
      name: 'j',
      intervalMs: 10,
      initialDelayMs: 1,
      run: async () => {
        await gate;
        finished = true;
        return {};
      },
    };
    const s = new Scheduler([job], alwaysLock, l.logger);
    s.start();
    await vi.advanceTimersByTimeAsync(1);
    let stopped = false;
    const p = s.stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);
    release();
    await p;
    expect(finished).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('erro do proprio lock (banco fora) nao derruba: vira aviso', async () => {
    const l = logs();
    const s = new Scheduler(
      [{ name: 'j', intervalMs: 50, initialDelayMs: 1, run: async () => ({}) }],
      async () => {
        throw Object.assign(new Error('x'), { code: '08006' });
      },
      l.logger,
    );
    s.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(l.warns[0]?.obj).toEqual({ job: 'j', code: '08006' });
    await s.stop();
  });
});
