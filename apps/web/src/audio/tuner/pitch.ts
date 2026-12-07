/**
 * Detector de pitch YIN (de Cheveigné & Kawahara, 2002), função pura.
 * Escolhido por: bom com fundamentais graves (a diferença quadrática não sofre com o viés
 * de amplitude da autocorrelação), poucos parâmetros e custo previsível. A normalização
 * cumulativa (CMND) evita o erro de oitava "para baixo"; o erro "para cima" (2º harmônico
 * dominando) é tratado por `preferLongerPeriod`.
 */

export interface PitchReading {
  /** Hz. */
  frequency: number;
  /** 0..1; 1 - CMND no período escolhido. Perto de 1 = sinal muito periódico. */
  clarity: number;
}

export interface PitchOptions {
  /** Limite grave em Hz (violão: E2 = 82,41; margem para corda baixa afrouxada). */
  minFrequency?: number;
  /** Limite agudo em Hz (E5 = 659; margem). */
  maxFrequency?: number;
  /** Limiar absoluto do CMND para aceitar um período (YIN usa 0,1 a 0,15). */
  threshold?: number;
  /** RMS mínimo (0..1 de fundo de escala) abaixo do qual o sinal é tratado como silêncio. */
  minRms?: number;
  /** Clareza mínima para devolver a leitura. */
  minClarity?: number;
  /**
   * Amostras integradas por lag (teto). Padrão 2048; para minFrequency < ~45 Hz o detector exige
   * integração >= 1,5 período do tom mais grave (baixo: ~2400 a 48 kHz), então suba aqui.
   */
  integration?: number;
  /** Verifica por harmônicos se o período não é na verdade um múltiplo (fundamental fraca). */
  verifyHarmonics?: boolean;
  /** Refina o período em lags longos (vários períodos), melhorando a precisão em cents. */
  refine?: boolean;
}

export const DEFAULT_PITCH_OPTIONS: Required<PitchOptions> = {
  minFrequency: 70,
  maxFrequency: 1000,
  threshold: 0.15,
  minRms: 0.002,
  minClarity: 0.85,
  integration: 2048,
  verifyHarmonics: true,
  refine: true,
};

export function rms(x: Float32Array): number {
  if (x.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < x.length; i += 1) {
    const v = x[i] ?? 0;
    sum += v * v;
  }
  return Math.sqrt(sum / x.length);
}

/**
 * Janela mínima de amostras para detectar `minFrequency` com integração `integration`.
 */
export function requiredWindow(sampleRate: number, minFrequency = 70, integration = 2048): number {
  return integration + Math.ceil(sampleRate / minFrequency) + 2;
}

/** Interpolação parabólica de um mínimo em `i` (devolve a posição fracionária). */
function parabolicMin(y: Float64Array, i: number): number {
  const a = y[i - 1] ?? 0;
  const b = y[i] ?? 0;
  const c = y[i + 1] ?? 0;
  const denom = a - 2 * b + c;
  return denom === 0 ? i : i + (0.5 * (a - c)) / denom;
}

export interface PitchDetail {
  /** Leitura aceita (clareza >= minClarity), ou null. */
  reading: PitchReading | null;
  /**
   * Melhor candidato mesmo quando rejeitado (clareza baixa / sem mínimo abaixo do limiar).
   * Serve ao modo diagnóstico; null só quando a janela é curta demais ou silenciosa.
   */
  candidate: PitchReading | null;
  /** RMS da janela analisada (0..1). */
  rms: number;
}

export function detectPitch(
  samples: Float32Array,
  sampleRate: number,
  options: PitchOptions = {},
): PitchReading | null {
  return analyzePitch(samples, sampleRate, options).reading;
}

export function analyzePitch(
  samples: Float32Array,
  sampleRate: number,
  options: PitchOptions = {},
): PitchDetail {
  const o = { ...DEFAULT_PITCH_OPTIONS, ...options };
  const minTau = Math.max(2, Math.floor(sampleRate / o.maxFrequency));
  const maxTau = Math.ceil(sampleRate / o.minFrequency);
  const integration = Math.min(o.integration, samples.length - maxTau - 1);
  // Precisa de pelo menos ~2 períodos do tom mais grave para a diferença ser confiável.
  if (integration < maxTau * 1.5) return { reading: null, candidate: null, rms: rms(samples) };

  // Janela mais recente (o fim do buffer é o som mais novo).
  const frame = samples.subarray(samples.length - integration - maxTau - 1);
  const level = rms(frame);
  if (level < o.minRms) return { reading: null, candidate: null, rms: level };

  const diff = new Float64Array(maxTau + 2);
  for (let tau = 1; tau <= maxTau + 1; tau += 1) {
    let sum = 0;
    for (let i = 0; i < integration; i += 1) {
      const d = (frame[i] ?? 0) - (frame[i + tau] ?? 0);
      sum += d * d;
    }
    diff[tau] = sum;
  }

  const cmnd = new Float64Array(maxTau + 2);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= maxTau + 1; tau += 1) {
    running += diff[tau] ?? 0;
    cmnd[tau] = running === 0 ? 1 : ((diff[tau] ?? 0) * tau) / running;
  }

  let tau = -1;
  for (let t = minTau; t <= maxTau; t += 1) {
    if ((cmnd[t] ?? 1) < o.threshold) {
      while (t + 1 <= maxTau && (cmnd[t + 1] ?? 1) < (cmnd[t] ?? 1)) t += 1;
      tau = t;
      break;
    }
  }
  if (tau < 0) {
    // Sem mínimo abaixo do limiar: devolve o menor CMND só como candidato de diagnóstico.
    let best = minTau;
    for (let t = minTau; t <= maxTau; t += 1) if ((cmnd[t] ?? 1) < (cmnd[best] ?? 1)) best = t;
    const c = Math.min(1, Math.max(0, 1 - (cmnd[best] ?? 1)));
    return {
      reading: null,
      candidate: { frequency: sampleRate / parabolicMin(cmnd, best), clarity: c },
      rms: level,
    };
  }

  tau = preferLongerPeriod(cmnd, tau, maxTau, minTau);
  if (o.verifyHarmonics) tau = verifyByHarmonics(samples, sampleRate, cmnd, tau, minTau, maxTau, o);

  const coarse = parabolicMin(cmnd, tau);
  const refined = o.refine ? refinePeriod(samples, coarse) : coarse;
  const clarity = Math.min(1, Math.max(0, 1 - (cmnd[tau] ?? 1)));
  const candidate = { frequency: sampleRate / refined, clarity };
  return { reading: clarity < o.minClarity ? null : candidate, candidate, rms: level };
}

/**
 * Refina o período medindo a diferença em lags de vários períodos (m·T): o erro de posição do
 * mínimo (em amostras) é o mesmo, mas dividido por m na estimativa de T. Em E4 (145 amostras a
 * 48 kHz) m chega a 8; em E2 (582) m = 3 ou 4. Faz m = 2, 4, 8 em sequência, cada etapa
 * partindo da anterior, porque com ruído a estimativa grossa pode estar a 1-2 amostras do
 * mínimo (E4, 20-30 cents) e a busca em m = 8 sozinha não a alcançaria. Usa a janela inteira.
 * Etapa que não achar mínimo interno ou destoar mais de 3% da anterior é descartada.
 */
export function refinePeriod(samples: Float32Array, coarse: number, maxMultiple = 8): number {
  const n = samples.length;
  const minIntegration = 1536;
  const limit = Math.min(maxMultiple, Math.floor((n - minIntegration - 8) / coarse));
  let period = coarse;
  for (let m = 2; m <= limit; m *= 2) {
    // 1ª etapa: janela larga (cobre o erro da estimativa grossa); depois o erro herdado é de poucos lags.
    const half = m === 2 ? 14 : 8;
    period = refineAt(samples, period, m, n, half) ?? period;
  }
  return period;
}

function refineAt(
  samples: Float32Array,
  prior: number,
  m: number,
  n: number,
  half: number,
): number | null {
  const centerLag = Math.round(prior * m);
  const lo = centerLag - half;
  const hi = centerLag + half;
  const integration = n - hi - 4;
  if (integration < 1024 || lo < 2) return null;
  const start = n - integration;
  const values = new Float64Array(hi - lo + 1);
  let best = 0;
  for (let lag = lo; lag <= hi; lag += 1) {
    let num = 0;
    let energy = 0;
    for (let i = 0; i < integration; i += 1) {
      const a = samples[start + i] ?? 0;
      const b = samples[start + i - lag] ?? 0;
      const d = a - b;
      num += d * d;
      energy += a * a + b * b;
    }
    const v = energy === 0 ? 2 : num / energy;
    values[lag - lo] = v;
    if (v < (values[best] ?? 2)) best = lag - lo;
  }
  if (best === 0 || best === values.length - 1) return null;
  const period = (lo + parabolicMin(values, best)) / m;
  return Math.abs(period / prior - 1) > 0.03 ? null : period;
}

/**
 * Amplitude (janela de Hann + Goertzel) numa frequência arbitrária, sobre as últimas `n` amostras.
 * Só serve para comparar picos entre si, então a escala não importa.
 */
class SpectralProbe {
  private readonly xw: Float64Array;
  private readonly cache = new Map<number, number>();

  constructor(
    samples: Float32Array,
    private readonly sampleRate: number,
    n = 4096,
  ) {
    const len = Math.min(n, samples.length);
    this.xw = new Float64Array(len);
    const off = samples.length - len;
    for (let i = 0; i < len; i += 1) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
      this.xw[i] = (samples[off + i] ?? 0) * w;
    }
  }

  amp(frequency: number): number {
    if (frequency <= 0 || frequency > this.sampleRate * 0.45) return 0;
    const key = Math.round(frequency * 16);
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;
    const w = (2 * Math.PI * frequency) / this.sampleRate;
    const coeff = 2 * Math.cos(w);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < this.xw.length; i += 1) {
      const s0 = (this.xw[i] ?? 0) + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const value = Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2));
    this.cache.set(key, value);
    return value;
  }
}

/**
 * Fundamental fraca (microfone de celular corta o grave; E2 chega a -20 dB): o YIN para no
 * primeiro mínimo, que pode ser o período de um harmônico (T/2, T/3, T/4). Se o espectro tem
 * energia nas posições "entre" os harmônicos do candidato (j/m · f, j não múltiplo de m) acima
 * do ruído vizinho, o período verdadeiro é m vezes maior. Testa m = 4, 3, 2 (o maior que passa).
 * A energia nessas posições é ~0 num tom cujo período é mesmo T.
 */
function verifyByHarmonics(
  samples: Float32Array,
  sampleRate: number,
  cmnd: Float64Array,
  tau: number,
  minTau: number,
  maxTau: number,
  o: { minFrequency: number },
): number {
  const f = sampleRate / parabolicMin(cmnd, tau);
  let probe: SpectralProbe | null = null;
  for (const m of [4, 3, 2]) {
    if (f / m < o.minFrequency * 0.95) continue;
    const longTau = tau * m;
    const slack = 2 + m;
    if (longTau + slack > maxTau) continue;
    probe ??= new SpectralProbe(samples, sampleRate);
    const main = Math.max(probe.amp(f), probe.amp(2 * f), probe.amp(3 * f));
    if (main === 0) return tau;
    const teeth = [1, m - 1, m + 1, 2 * m + 1]
      .filter((j, idx, all) => j >= 1 && j % m !== 0 && all.indexOf(j) === idx)
      .map((j) => probe?.amp((j / m) * f) ?? 0)
      .sort((a, b) => b - a);
    const evidence = ((teeth[0] ?? 0) + (teeth[1] ?? 0)) / 2;
    const noise = (probe.amp(f * (1 - 0.5 / m)) + probe.amp(f * (1 + 0.5 / m))) / 2;
    const ratio = m === 2 ? 0.06 : 0.12;
    if (evidence > Math.max(3 * noise, ratio * main)) {
      let best = Math.max(minTau, longTau - slack);
      for (let t = best; t <= longTau + slack; t += 1) {
        if ((cmnd[t] ?? 1) < (cmnd[best] ?? 1)) best = t;
      }
      return best;
    }
  }
  return tau;
}

/**
 * Erro de oitava para cima: com 2º harmônico forte, o sinal quase se repete em T/2 e o CMND
 * já cai sob o limiar lá. Se em 2T o CMND for bem menor, o período verdadeiro é 2T.
 * Um tom puro tem CMND ~0 nos dois pontos, então não dispara (exige melhora de >2x e acima do piso).
 */
function preferLongerPeriod(
  cmnd: Float64Array,
  tau: number,
  maxTau: number,
  minTau: number,
): number {
  let current = tau;
  for (let guard = 0; guard < 2; guard += 1) {
    const target = current * 2;
    if (target + 2 > maxTau || target < minTau) break;
    let best = target - 2;
    for (let t = target - 2; t <= target + 2; t += 1) {
      if ((cmnd[t] ?? 1) < (cmnd[best] ?? 1)) best = t;
    }
    const here = cmnd[current] ?? 1;
    if (here > 0.03 && (cmnd[best] ?? 1) < here * 0.5) current = best;
    else break;
  }
  return current;
}

/**
 * Opções do detector e do analisador (janela) para uma faixa de frequência.
 * A integração é 1,6x o maior período (mínimo 2048) e a janela = integração + maxTau,
 * arredondada para múltiplo de 1024. Violão (70 Hz, 48 kHz): 4096, igual ao padrão atual.
 * Baixo (33 Hz, 48 kHz): integração 2328, janela 4096; a 44,1 kHz também 4096.
 */
export function analyzerSettingsFor(
  sampleRate: number,
  range: { minFrequency: number; maxFrequency: number },
): {
  frameSize: number;
  pitch: Required<Pick<PitchOptions, 'minFrequency' | 'maxFrequency' | 'integration'>>;
} {
  const maxTau = Math.ceil(sampleRate / range.minFrequency);
  const integration = Math.max(2048, Math.ceil(maxTau * 1.6));
  const frameSize = Math.max(
    4096,
    Math.ceil(requiredWindow(sampleRate, range.minFrequency, integration) / 1024) * 1024,
  );
  return {
    frameSize,
    pitch: { minFrequency: range.minFrequency, maxFrequency: range.maxFrequency, integration },
  };
}
