export interface SchedulerLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface SchedulerJob {
  /** Nome estavel (vai para o log). */
  name: string;
  intervalMs: number;
  /** Atraso da primeira execucao; padrao = min(intervalo, 5 s). */
  initialDelayMs?: number;
  /** Devolve so contagens (nunca ids nem dados de usuarios): vai para o log. */
  run(): Promise<Record<string, number>>;
}

/**
 * Exclusao mutua entre processos: executa `fn` so se obtiver o lock (advisory do Postgres) e devolve `false` se outro processo
 * o detem. O lock vale so durante `fn`; erro de `fn` propaga.
 */
export type JobLock = (jobName: string, fn: () => Promise<void>) => Promise<boolean>;

/**
 * Agendador in-process (uma replica). Cada tarefa roda em cadeia de timeouts (sem sobreposicao de si mesma); o erro de uma
 * execucao e registrado e a proxima acontece no intervalo normal; `stop()` espera as execucoes em andamento.
 * Logs: so nome da tarefa, contagens e classe do erro (SQLSTATE), sem dado pessoal.
 */
export class Scheduler {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly running = new Set<Promise<void>>();
  private stopped = true;

  constructor(
    private readonly jobs: readonly SchedulerJob[],
    private readonly lock: JobLock,
    private readonly logger: SchedulerLogger,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    for (const job of this.jobs) {
      this.schedule(job, job.initialDelayMs ?? Math.min(job.intervalMs, 5000));
    }
    this.logger.info({ jobs: this.jobs.map((j) => j.name) }, 'scheduler.started');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    await Promise.allSettled([...this.running]);
    this.logger.info({}, 'scheduler.stopped');
  }

  /** Uma execucao imediata (testes e comandos manuais); nunca rejeita. */
  async runOnce(job: SchedulerJob): Promise<void> {
    const p = this.execute(job);
    this.running.add(p);
    try {
      await p;
    } finally {
      this.running.delete(p);
    }
  }

  private schedule(job: SchedulerJob, delayMs: number): void {
    if (this.stopped) return;
    const t = setTimeout(() => {
      this.timers.delete(job.name);
      void this.runOnce(job).finally(() => this.schedule(job, job.intervalMs));
    }, delayMs);
    t.unref();
    this.timers.set(job.name, t);
  }

  private async execute(job: SchedulerJob): Promise<void> {
    const started = Date.now();
    try {
      let counts: Record<string, number> = {};
      const ran = await this.lock(job.name, async () => {
        counts = await job.run();
      });
      if (!ran) this.logger.info({ job: job.name }, 'scheduler.job.skipped_locked');
      else
        this.logger.info(
          { job: job.name, ms: Date.now() - started, ...counts },
          'scheduler.job.done',
        );
    } catch (err) {
      // So a classe do erro: nunca a mensagem (pode carregar SQL/valores).
      this.logger.warn(
        { job: job.name, code: (err as { code?: unknown } | null)?.code },
        'scheduler.job.failed',
      );
    }
  }
}
