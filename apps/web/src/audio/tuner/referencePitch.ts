/**
 * Referência do lá central (A4) do afinador. Módulo mínimo, sem dependência do worklet: a tela
 * importa direto daqui sem puxar o módulo de áudio (carregado sob demanda).
 */
export const A4_HZ = 440;
export const A4_MIN_HZ = 430;
export const A4_MAX_HZ = 450;
export const A4_STORAGE_KEY = 'cifrai.tuner.a4Hz';

/** Mantém a referência A4 em 430..450 Hz (passo de 1 Hz); valores inválidos viram 440. */
export function clampA4(value: number): number {
  if (!Number.isFinite(value)) return A4_HZ;
  return Math.min(A4_MAX_HZ, Math.max(A4_MIN_HZ, Math.round(value)));
}

/** Lê a referência salva neste aparelho (440 se ausente, inválida ou sem localStorage). */
export function loadReferencePitch(): number {
  try {
    const raw = globalThis.localStorage?.getItem(A4_STORAGE_KEY);
    if (raw === null || raw === undefined) return A4_HZ;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= A4_MIN_HZ && parsed <= A4_MAX_HZ ? parsed : A4_HZ;
  } catch {
    return A4_HZ;
  }
}

/** Salva só neste aparelho; falha silenciosa (modo privado, cota). */
export function saveReferencePitch(a4Hz: number): void {
  try {
    globalThis.localStorage?.setItem(A4_STORAGE_KEY, String(clampA4(a4Hz)));
  } catch {
    /* sem persistência: vale só nesta sessão */
  }
}
