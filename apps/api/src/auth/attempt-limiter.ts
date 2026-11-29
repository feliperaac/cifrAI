/**
 * Contador de tentativas por chave, em memoria do processo (uma replica; ver ADR-0004 §4).
 * `take` e sincrono: o teste e o incremento acontecem no mesmo turno do event loop, entao requisicoes
 * paralelas nao leem o mesmo valor (sem janela entre "ler" e "incrementar").
 */
export interface AttemptLimiterOptions {
  max: number;
  windowMs: number;
  now?: () => number;
}

export type TakeResult = { allowed: true } | { allowed: false; retryAfterSec: number };

const SWEEP_THRESHOLD = 10_000;

export class AttemptLimiter {
  private readonly entries = new Map<string, { count: number; resetAt: number }>();
  private readonly now: () => number;

  constructor(private readonly opts: AttemptLimiterOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Reserva uma tentativa. Quando negada, nao incrementa. */
  take(key: string): TakeResult {
    const t = this.now();
    if (this.entries.size >= SWEEP_THRESHOLD) this.sweep(t);
    let e = this.entries.get(key);
    if (!e || e.resetAt <= t) {
      e = { count: 0, resetAt: t + this.opts.windowMs };
      this.entries.set(key, e);
    }
    if (e.count >= this.opts.max) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((e.resetAt - t) / 1000)) };
    }
    e.count += 1;
    return { allowed: true };
  }

  /** Devolve a tentativa reservada (login bem-sucedido nao conta como falha). */
  refund(key: string): void {
    const e = this.entries.get(key);
    if (e && e.count > 0 && e.resetAt > this.now()) e.count -= 1;
  }

  private sweep(t: number): void {
    for (const [k, e] of this.entries) if (e.resetAt <= t) this.entries.delete(k);
  }
}
