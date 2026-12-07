/** Dinâmica e nível compartilhados pelas variantes do grave (F3-08). */

export function peakOf(x: Float32Array): number {
  let peak = 0;
  for (const v of x) peak = Math.max(peak, Math.abs(v));
  return peak;
}

/**
 * Limitador com antecipação (offline) de ganho lento: reduz o pico do ataque a no máximo
 * `ratio` vezes o pico sustentado (0,12..0,5 s) sem distorcer, porque o ganho muda mais devagar
 * que um ciclo da fundamental. Sem isso o ataque dita a normalização e a nota fica baixa.
 */
export function shapeDynamics(
  x: Float32Array<ArrayBuffer>,
  sampleRate: number,
  frequency: number,
  ratio: number,
  sustainExponent: number,
): void {
  const from = Math.floor(0.12 * sampleRate);
  const to = Math.min(x.length, Math.floor(0.5 * sampleRate));
  let sustained = 0;
  for (let i = from; i < to; i += 1) sustained = Math.max(sustained, Math.abs(x[i] ?? 0));
  if (sustained === 0) return;
  const threshold = sustained * ratio;
  const hop = Math.max(1, Math.floor(0.001 * sampleRate));
  const blocks = Math.ceil(x.length / hop);
  const radius = Math.max(4, Math.ceil(2 / frequency / (hop / sampleRate)));
  const blockPeak = new Float32Array(blocks);
  for (let i = 0; i < x.length; i += 1) {
    const b = Math.floor(i / hop);
    blockPeak[b] = Math.max(blockPeak[b] ?? 0, Math.abs(x[i] ?? 0));
  }
  const gain = new Float32Array(blocks);
  const holdPeak = new Float32Array(blocks);
  for (let b = 0; b < blocks; b += 1) {
    let hold = 0;
    for (let k = Math.max(0, b - radius); k <= Math.min(blocks - 1, b + radius); k += 1)
      hold = Math.max(hold, blockPeak[k] ?? 0);
    holdPeak[b] = hold;
    gain[b] = hold > threshold ? threshold / hold : 1;
  }
  let smoothed: Float32Array = gain;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = new Float32Array(blocks);
    for (let b = 0; b < blocks; b += 1) {
      let sum = 0;
      let count = 0;
      for (let k = Math.max(0, b - radius); k <= Math.min(blocks - 1, b + radius); k += 1) {
        sum += smoothed[k] ?? 1;
        count += 1;
      }
      next[b] = sum / count;
    }
    smoothed = next;
  }
  for (let b = 0; b < blocks; b += 1) {
    // Sustain: a cauda sobe até +14 dB (compressão lenta, ~1:1,5), sem passar do teto.
    const level = Math.max(holdPeak[b] ?? 0, sustained * 1e-3);
    const lift = Math.min(5, Math.max(1, (sustained / level) ** sustainExponent));
    const limited = level * (smoothed[b] ?? 1) * lift;
    smoothed[b] =
      limited > threshold ? ((smoothed[b] ?? 1) * threshold) / limited : (smoothed[b] ?? 1) * lift;
  }
  for (let i = 0; i < x.length; i += 1) {
    const pos = i / hop - 0.5;
    const b0 = Math.min(blocks - 1, Math.max(0, Math.floor(pos)));
    const b1 = Math.min(blocks - 1, b0 + 1);
    const f = Math.min(1, Math.max(0, pos - b0));
    x[i] = (x[i] ?? 0) * ((smoothed[b0] ?? 1) * (1 - f) + (smoothed[b1] ?? 1) * f);
  }
}
