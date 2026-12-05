export const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS = 5 * 60_000;
/** Teto para `Retry-After`: um servidor (ou proxy) com valor absurdo não deixa o app mudo por horas. */
export const RETRY_AFTER_MAX_MS = 15 * 60_000;

/** Exponencial com "equal jitter": metade fixa + metade aleatória, para não sincronizar vários aparelhos. */
export function backoffDelayMs(attempt: number, random: () => number): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** Espera até a próxima tentativa: nunca menor que o `Retry-After` do servidor. */
export function nextRetryDelayMs(
  attempt: number,
  retryAfterMs: number | null,
  random: () => number,
): number {
  const retryAfter = Math.min(RETRY_AFTER_MAX_MS, Math.max(0, retryAfterMs ?? 0));
  return Math.max(backoffDelayMs(attempt, random), retryAfter);
}
