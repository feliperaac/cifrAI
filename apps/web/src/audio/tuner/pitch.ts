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
}

export const DEFAULT_PITCH_OPTIONS: Required<PitchOptions> = {
  minFrequency: 70,
  maxFrequency: 1000,
  threshold: 0.15,
  minRms: 0.002,
  minClarity: 0.85,
  integration: 2048,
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

export function detectPitch(
  samples: Float32Array,
  sampleRate: number,
  options: PitchOptions = {},
): PitchReading | null {
  const o = { ...DEFAULT_PITCH_OPTIONS, ...options };
  const minTau = Math.max(2, Math.floor(sampleRate / o.maxFrequency));
  const maxTau = Math.ceil(sampleRate / o.minFrequency);
  const integration = Math.min(o.integration, samples.length - maxTau - 1);
  // Precisa de pelo menos ~2 períodos do tom mais grave para a diferença ser confiável.
  if (integration < maxTau * 1.5) return null;

  // Janela mais recente (o fim do buffer é o som mais novo).
  const frame = samples.subarray(samples.length - integration - maxTau - 1);
  if (rms(frame) < o.minRms) return null;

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
  if (tau < 0) return null;

  tau = preferLongerPeriod(cmnd, tau, maxTau, minTau);

  const refined = parabolicMin(cmnd, tau);
  const clarity = Math.min(1, Math.max(0, 1 - (cmnd[tau] ?? 1)));
  if (clarity < o.minClarity) return null;
  return { frequency: sampleRate / refined, clarity };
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
