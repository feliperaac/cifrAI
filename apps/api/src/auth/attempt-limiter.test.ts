import { describe, expect, it } from 'vitest';
import { AttemptLimiter } from './attempt-limiter.js';

describe('AttemptLimiter', () => {
  it('nega apos max, informa Retry-After e reabre ao fim da janela', () => {
    let t = 0;
    const l = new AttemptLimiter({ max: 2, windowMs: 10_000, now: () => t });
    expect(l.take('a').allowed).toBe(true);
    expect(l.take('a').allowed).toBe(true);
    t = 4_000;
    expect(l.take('a')).toEqual({ allowed: false, retryAfterSec: 6 });
    expect(l.take('b').allowed).toBe(true);
    t = 10_000;
    expect(l.take('a').allowed).toBe(true);
  });

  it('refund devolve a tentativa', () => {
    const l = new AttemptLimiter({ max: 1, windowMs: 1000, now: () => 0 });
    expect(l.take('a').allowed).toBe(true);
    l.refund('a');
    expect(l.take('a').allowed).toBe(true);
    expect(l.take('a').allowed).toBe(false);
  });
});
