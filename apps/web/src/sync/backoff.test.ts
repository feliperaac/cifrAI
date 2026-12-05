import { describe, expect, it } from 'vitest';
import {
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  backoffDelayMs,
  nextRetryDelayMs,
  RETRY_AFTER_MAX_MS,
} from './backoff';

describe('backoff exponencial com jitter', () => {
  it('dobra a cada tentativa e fica entre 50% e 100% do teto', () => {
    for (const [attempt, ceiling] of [
      [1, BACKOFF_BASE_MS],
      [2, BACKOFF_BASE_MS * 2],
      [3, BACKOFF_BASE_MS * 4],
    ] as const) {
      expect(backoffDelayMs(attempt, () => 0)).toBe(ceiling / 2);
      expect(backoffDelayMs(attempt, () => 1)).toBe(ceiling);
    }
  });

  it('para de crescer em BACKOFF_MAX_MS', () => {
    expect(backoffDelayMs(40, () => 1)).toBe(BACKOFF_MAX_MS);
  });

  it('nunca espera menos que o Retry-After', () => {
    expect(nextRetryDelayMs(1, 30_000, () => 0)).toBe(30_000);
    expect(nextRetryDelayMs(1, 100, () => 0)).toBe(BACKOFF_BASE_MS / 2);
    expect(nextRetryDelayMs(1, null, () => 1)).toBe(BACKOFF_BASE_MS);
  });

  it('limita um Retry-After absurdo', () => {
    expect(nextRetryDelayMs(1, 24 * 3_600_000, () => 0)).toBe(RETRY_AFTER_MAX_MS);
  });
});
