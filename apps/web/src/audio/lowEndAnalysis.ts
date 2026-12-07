/**
 * Medições objetivas do som grave (F3-08): espectro, harmônicos, envelope e nível. Usadas nos
 * testes e na tela de dev (/dev/audio). Não são usadas pelo app em produção.
 */

export interface LevelStats {
  peakDb: number;
  /** RMS dos primeiros `windowS` segundos (dBFS). */
  rmsDb: number;
  /** Pico / RMS em dB (quanto menor, mais "cheio" o som para o mesmo pico). */
  crestDb: number;
}

const toDb = (v: number): number => 20 * Math.log10(Math.max(v, 1e-9));

export function levelStats(x: Float32Array, sampleRate: number, windowS = 1.5): LevelStats {
  const n = Math.min(x.length, Math.floor(windowS * sampleRate));
  let peak = 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const v = x[i] ?? 0;
    peak = Math.max(peak, Math.abs(v));
    sum += v * v;
  }
  const rms = Math.sqrt(sum / Math.max(1, n));
  return { peakDb: toDb(peak), rmsDb: toDb(rms), crestDb: toDb(peak) - toDb(rms) };
}

type FilterKind = 'lowpass' | 'highpass' | 'bandpass';

/** Biquad RBJ (forma direta I) sobre uma cópia do sinal. */
export function biquad(
  x: Float32Array,
  kind: FilterKind,
  hz: number,
  q: number,
  sampleRate: number,
): Float32Array<ArrayBuffer> {
  const w0 = (2 * Math.PI * Math.min(hz, sampleRate * 0.45)) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  let b0: number;
  let b1: number;
  let b2: number;
  if (kind === 'lowpass') {
    b0 = (1 - cos) / 2;
    b1 = 1 - cos;
    b2 = b0;
  } else if (kind === 'highpass') {
    b0 = (1 + cos) / 2;
    b1 = -(1 + cos);
    b2 = b0;
  } else {
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
  }
  const nb0 = b0 / a0;
  const nb1 = b1 / a0;
  const nb2 = b2 / a0;
  const na1 = (-2 * cos) / a0;
  const na2 = (1 - alpha) / a0;
  const y = new Float32Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i += 1) {
    const xi = x[i] ?? 0;
    const yi = nb0 * xi + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = yi;
    y[i] = yi;
  }
  return y;
}

/**
 * Simula um alto-falante de celular: passa-alta de 4ª ordem (Butterworth) em `cutoffHz`. A
 * resposta real varia por aparelho (tipicamente -12 dB/oitava abaixo de 150..300 Hz).
 */
export function phoneSpeaker(
  x: Float32Array,
  sampleRate: number,
  cutoffHz = 180,
): Float32Array<ArrayBuffer> {
  let y: Float32Array<ArrayBuffer> = biquad(x, 'highpass', cutoffHz, 0.5412, sampleRate);
  y = biquad(y, 'highpass', cutoffHz, 1.3066, sampleRate);
  return y;
}

/** FFT radix-2 in-place (tamanho potência de 2). */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j] ?? 0, re[i] ?? 0];
      [im[i], im[j]] = [im[j] ?? 0, im[i] ?? 0];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k += 1) {
        const a = i + k;
        const b = a + len / 2;
        const xr = (re[b] ?? 0) * cr - (im[b] ?? 0) * ci;
        const xi = (re[b] ?? 0) * ci + (im[b] ?? 0) * cr;
        re[b] = (re[a] ?? 0) - xr;
        im[b] = (im[a] ?? 0) - xi;
        re[a] = (re[a] ?? 0) + xr;
        im[a] = (im[a] ?? 0) + xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

export interface Spectrum {
  /** Amplitude (0..1, senoide de amplitude A vira A) por bin. */
  magnitude: Float64Array;
  binHz: number;
}

/** Espectro de amplitude (janela de Hann, zero-padding até potência de 2 >= 4x a janela). */
export function spectrum(
  x: Float32Array,
  sampleRate: number,
  startS: number,
  lengthS: number,
): Spectrum {
  const start = Math.floor(startS * sampleRate);
  const len = Math.min(Math.floor(lengthS * sampleRate), x.length - start);
  let size = 1;
  while (size < len * 2) size <<= 1;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  let wsum = 0;
  for (let i = 0; i < len; i += 1) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
    re[i] = (x[start + i] ?? 0) * w;
    wsum += w;
  }
  fft(re, im);
  const magnitude = new Float64Array(size / 2);
  for (let k = 0; k < magnitude.length; k += 1) {
    magnitude[k] = (2 * Math.hypot(re[k] ?? 0, im[k] ?? 0)) / wsum;
  }
  return { magnitude, binHz: sampleRate / size };
}

/** Pico espectral (frequência interpolada em Hz e amplitude) em [lo, hi] Hz. */
export function peakNear(
  s: Spectrum,
  lo: number,
  hi: number,
): { frequency: number; amplitude: number } {
  const from = Math.max(1, Math.floor(lo / s.binHz));
  const to = Math.min(s.magnitude.length - 2, Math.ceil(hi / s.binHz));
  let best = from;
  for (let k = from; k <= to; k += 1)
    if ((s.magnitude[k] ?? 0) > (s.magnitude[best] ?? 0)) best = k;
  const a = Math.log(Math.max(s.magnitude[best - 1] ?? 0, 1e-12));
  const b = Math.log(Math.max(s.magnitude[best] ?? 0, 1e-12));
  const c = Math.log(Math.max(s.magnitude[best + 1] ?? 0, 1e-12));
  const denom = a - 2 * b + c;
  const delta = denom === 0 ? 0 : (0.5 * (a - c)) / denom;
  return {
    frequency: (best + delta) * s.binHz,
    amplitude: s.magnitude[best] ?? 0,
  };
}

/** Afinação da fundamental (Hz) medida no pico espectral de 1 s, a partir de 0,15 s. */
export function measureFundamental(x: Float32Array, sampleRate: number, nominal: number): number {
  const s = spectrum(x, sampleRate, 0.15, 1);
  return peakNear(s, nominal * 0.97, nominal * 1.03).frequency;
}

/**
 * Afinação (Hz) inferida de harmônicos específicos: mediana de (frequência do parcial k / k).
 * Serve quando a fundamental está atenuada de propósito (variante de celular): a altura percebida
 * vem do espaçamento dos harmônicos.
 */
export function measureHarmonicPitch(
  x: Float32Array,
  sampleRate: number,
  nominal: number,
  harmonics: readonly number[],
): number {
  const s = spectrum(x, sampleRate, 0.15, 1);
  const estimates = harmonics
    .map((k) => peakNear(s, nominal * k * 0.985, nominal * k * 1.015).frequency / k)
    .sort((a, b) => a - b);
  return estimates[Math.floor(estimates.length / 2)] ?? nominal;
}

export interface HarmonicLine {
  harmonic: number;
  frequency: number;
  /** dB relativo à fundamental. */
  relativeDb: number;
  /** Desvio em cents em relação a k * fundamental nominal (inarmonicidade). */
  stretchCents: number;
}

/** Primeiros `count` harmônicos (janela 0,15..0,65 s), relativos à fundamental. */
export function harmonicLines(
  x: Float32Array,
  sampleRate: number,
  nominal: number,
  count = 6,
): HarmonicLine[] {
  const s = spectrum(x, sampleRate, 0.15, 0.5);
  const f1 = peakNear(s, nominal * 0.97, nominal * 1.03);
  const lines: HarmonicLine[] = [];
  for (let k = 1; k <= count; k += 1) {
    const p = peakNear(s, nominal * k * 0.97, nominal * k * 1.06);
    lines.push({
      harmonic: k,
      frequency: p.frequency,
      relativeDb: toDb(p.amplitude) - toDb(f1.amplitude),
      stretchCents: 1200 * Math.log2(p.frequency / (k * nominal)),
    });
  }
  return lines;
}

/** Energia (dB, RMS) numa banda do espectro de `startS` a `startS + 0,5` s (padrão 0,15 s). */
export function bandLevelDb(
  x: Float32Array,
  sampleRate: number,
  lo: number,
  hi: number,
  startS = 0.15,
): number {
  const s = spectrum(x, sampleRate, startS, 0.5);
  let sum = 0;
  for (let k = Math.floor(lo / s.binHz); k <= Math.ceil(hi / s.binHz); k += 1) {
    sum += (s.magnitude[k] ?? 0) ** 2 / 2;
  }
  return 10 * Math.log10(Math.max(sum, 1e-18));
}

export interface EnvelopeStats {
  /** Tempo (s) até o pico de RMS em janelas de 10 ms. */
  attackS: number;
  /** Tempo (s) do pico até cair 20 dB (RMS em janelas de 50 ms); null se não cai na duração. */
  t20S: number | null;
}

export function envelopeStats(x: Float32Array, sampleRate: number): EnvelopeStats {
  const rmsAt = (from: number, win: number): number => {
    let s = 0;
    for (let i = from; i < Math.min(x.length, from + win); i += 1) s += (x[i] ?? 0) ** 2;
    return Math.sqrt(s / win);
  };
  const fine = Math.floor(0.01 * sampleRate);
  let best = 0;
  let bestAt = 0;
  for (let from = 0; from < 0.5 * sampleRate; from += fine) {
    const r = rmsAt(from, fine);
    if (r > best) {
      best = r;
      bestAt = from;
    }
  }
  const coarse = Math.floor(0.05 * sampleRate);
  const peakWindow = rmsAt(bestAt, coarse);
  let t20S: number | null = null;
  for (let from = bestAt; from + coarse < x.length; from += coarse) {
    if (rmsAt(from, coarse) < peakWindow * 0.1) {
      t20S = (from - bestAt) / sampleRate;
      break;
    }
  }
  return { attackS: bestAt / sampleRate, t20S };
}

/** Centroide espectral (Hz) da janela [`startS`, `startS + lengthS`], ponderado pela potência. */
export function spectralCentroidHz(
  x: Float32Array,
  sampleRate: number,
  startS = 0.15,
  lengthS = 0.5,
): number {
  const s = spectrum(x, sampleRate, startS, lengthS);
  let weighted = 0;
  let total = 0;
  for (let k = 1; k < s.magnitude.length; k += 1) {
    const power = (s.magnitude[k] ?? 0) ** 2;
    weighted += power * k * s.binHz;
    total += power;
  }
  return total > 0 ? weighted / total : 0;
}

function partialPower(s: Spectrum, nominal: number, from: number, to: number): number {
  let sum = 0;
  for (let k = from; k <= to; k += 1) {
    // Faixa de +-1,5% (ao menos 1,5 bin) em torno do parcial k: cobre inarmonicidade e batimentos.
    const half = Math.max(nominal * k * 0.015, 1.5 * s.binHz);
    const lo = Math.max(1, Math.floor((nominal * k - half) / s.binHz));
    const hi = Math.min(s.magnitude.length - 1, Math.ceil((nominal * k + half) / s.binHz));
    for (let b = lo; b <= hi; b += 1) sum += (s.magnitude[b] ?? 0) ** 2 / 2;
  }
  return sum;
}

/** Potência acima de `hz` em relação à fundamental, em dB (janela de 0,5 s a partir de `startS`). */
export function highEnergyDb(
  x: Float32Array,
  sampleRate: number,
  nominal: number,
  hz = 1200,
  startS = 0.15,
): number {
  const s = spectrum(x, sampleRate, startS, 0.5);
  let high = 0;
  for (let k = Math.floor(hz / s.binHz); k < s.magnitude.length; k += 1)
    high += (s.magnitude[k] ?? 0) ** 2 / 2;
  const fundamental = partialPower(s, nominal, 1, 1);
  return 10 * Math.log10(Math.max(high, 1e-18) / Math.max(fundamental, 1e-18));
}

/** Potência dos parciais 7..16 em relação à fundamental, em dB (janela de 0,5 s). */
export function upperPartialsDb(
  x: Float32Array,
  sampleRate: number,
  nominal: number,
  startS = 0.15,
): number {
  const s = spectrum(x, sampleRate, startS, 0.5);
  const upper = partialPower(s, nominal, 7, 16);
  const fundamental = partialPower(s, nominal, 1, 1);
  return 10 * Math.log10(Math.max(upper, 1e-18) / Math.max(fundamental, 1e-18));
}

/**
 * Quanto mais rápido os parciais 7..16 caem que a fundamental (dB): queda dos agudos entre 0,2 e
 * 1,2 s menos a queda da fundamental no mesmo intervalo. Cordas reais: agudos morrem bem antes
 * (valores positivos e altos); síntese metálica: ~0 (todos os parciais duram igual).
 */
export function upperDecayExcessDb(x: Float32Array, sampleRate: number, nominal: number): number {
  const at = (startS: number) => {
    const s = spectrum(x, sampleRate, startS, 0.4);
    return {
      upper: 10 * Math.log10(Math.max(partialPower(s, nominal, 7, 16), 1e-18)),
      fundamental: 10 * Math.log10(Math.max(partialPower(s, nominal, 1, 1), 1e-18)),
    };
  };
  const early = at(0.2);
  const late = at(1.2);
  return early.upper - late.upper - (early.fundamental - late.fundamental);
}

export interface MetalMetrics {
  centroidHz: number;
  /** Potência > 1,2 kHz re fundamental (dB): menor = mais escuro/redondo. */
  highDb: number;
  /** Potência dos parciais 7..16 re fundamental (dB). */
  upperDb: number;
  /** Queda extra dos agudos (dB em 1 s) além da queda da fundamental: maior = mais natural. */
  decayExcessDb: number;
}

export function metalMetrics(x: Float32Array, sampleRate: number, nominal: number): MetalMetrics {
  return {
    centroidHz: spectralCentroidHz(x, sampleRate),
    highDb: highEnergyDb(x, sampleRate, nominal),
    upperDb: upperPartialsDb(x, sampleRate, nominal),
    decayExcessDb: upperDecayExcessDb(x, sampleRate, nominal),
  };
}
