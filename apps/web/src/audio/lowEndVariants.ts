import {
  allpassDelay,
  averagerDelay,
  DEFAULT_SYNTH,
  mulberry32,
  onePoleDelay,
  solveFractionalDelay,
  STRING_VOICES,
  synthesizePluck,
} from './karplusStrong';
import { biquad } from './lowEndAnalysis';
import { renderBass, type BassProfile } from './lowEndBass';
import { peakOf, shapeDynamics } from './lowEndDynamics';
import { enhanceLowEnd, LOW_END_VOICE } from './lowEnd';

/**
 * Variantes de timbre para o baixo (E1 A1 D2 G2) e as cordas graves do violão (E2 A2 D3), F3-08.
 * Tudo é síntese offline por nota (buffer em cache): o custo em tempo de execução do áudio é o
 * mesmo de tocar qualquer buffer; o custo extra está só na primeira vez que a nota é gerada.
 *
 * - `current`: o som que o app usa hoje (padrão até o usuário escolher).
 * - `natural`: corpo da caixa, decaimento por frequência, dispersão (inarmonicidade leve),
 *   posição do dedo, estalo do dedo, variação sutil por nota. Mantém a fundamental.
 * - `presence`: `natural` + harmônicos 2..4 sintetizados com fase e envelope da fundamental
 *   (sem distorção), para dar presença em fones e caixas pequenas.
 * - `phone`: como `presence`, com harmônicos mais fortes e a fundamental reduzida (o alto-falante
 *   do celular não a reproduz: o ouvido reconstrói o tom grave a partir dos harmônicos).
 *
 * Rodada 2 (só baixo, síntese modal em `lowEndBass.ts`; no violão cada uma cai na irmã da rodada 1):
 * - `bassRound`: dedo macio, fundamental forte, agudos curtos (sem metal).
 * - `bassWarm`: como `bassRound` com mais médios (150..500 Hz).
 * - `bassPhone`: como `bassWarm` com a faixa de 200..400 Hz mais forte; fundamental ainda dominante.
 */
export type LowEndVariantId =
  'current' | 'natural' | 'presence' | 'phone' | 'bassRound' | 'bassWarm' | 'bassPhone';

/** Variantes da rodada 1 (KS) e da rodada 2 (modal, só para o baixo; no violão caem na irmã). */
export type Round1Id = 'natural' | 'presence' | 'phone';
export type Round2Id = 'bassRound' | 'bassWarm' | 'bassPhone';
export const ROUND1_IDS: readonly Round1Id[] = ['natural', 'presence', 'phone'];
export const ROUND2_IDS: readonly Round2Id[] = ['bassRound', 'bassWarm', 'bassPhone'];
const ROUND2_SIBLING: Record<Round2Id, Round1Id> = {
  bassRound: 'natural',
  bassWarm: 'presence',
  bassPhone: 'phone',
};

export const LOW_END_VARIANT_IDS: readonly LowEndVariantId[] = [
  'current',
  'natural',
  'presence',
  'phone',
  'bassRound',
  'bassWarm',
  'bassPhone',
];

export const LOW_END_VARIANT_LABELS: Record<LowEndVariantId, string> = {
  current: 'Atual',
  natural: 'Natural (corpo da caixa)',
  presence: 'Presença (harmônicos 2 a 4)',
  phone: 'Celular (fundamental reduzida)',
  bassRound: 'Redondo (dedo macio, agudos curtos)',
  bassWarm: 'Quente (mais médios, agudos curtos)',
  bassPhone: 'Celular suave (médios fortes, fundamental presente)',
};

/** Rótulo curto com a rodada, para a tela /dev/audio. */
export function lowEndLabelWithRound(id: LowEndVariantId): string {
  if (id === 'current') return LOW_END_VARIANT_LABELS[id];
  const round = (ROUND2_IDS as readonly string[]).includes(id) ? 'Rodada 2' : 'Rodada 1';
  return `${round}: ${LOW_END_VARIANT_LABELS[id]}`;
}

export type LowEndInstrument = 'bass' | 'guitar';

export interface LowEndRequest {
  frequency: number;
  sampleRate: number;
  instrument: LowEndInstrument;
  /** Violão: 0 = 6ª corda, 1 = 5ª, 2 = 4ª (escolhe a voz e a semente do som atual). */
  stringIndex?: number;
  /** 0..1: mais forte = ataque mais brilhante e estalo maior (padrão 0.85). */
  velocity?: number;
}

/** Tem de ser grave o bastante para a variante valer (cordas agudas do violão ficam como estão). */
export const LOW_END_MAX_HZ = 200;

interface BodyMode {
  hz: number;
  q: number;
  gain: number;
}

interface Harmonics {
  /**
   * Frequência mínima (Hz) do 1º harmônico sintetizado. 0 = harmônicos 2, 3 e 4. Com 200, o
   * grupo sobe (E1 41 Hz: 4, 5, 6) até cair na faixa que o alto-falante de celular reproduz.
   */
  firstHarmonicHz: number;
  /** Amplitude relativa à fundamental dos 3 harmônicos consecutivos sintetizados. */
  gains: readonly [number, number, number];
  /** Fase de cada harmônico (rad): espalhar reduz o pico para o mesmo RMS. */
  phases: readonly [number, number, number];
  /** 0..1: quanto da fundamental original permanece (alto-falante pequeno não a reproduz). */
  fundamentalKeep: number;
  /** Expoente do envelope (<1: harmônicos duram mais que a fundamental, presença na cauda). */
  envelopeExponent: number;
}

interface Profile {
  damping: number;
  loopSmoothing: number;
  attackSoftness: number;
  pluckPosition: number;
  /** Ruído na excitação relativo ao triângulo de deslocamento do dedo (0 = só triângulo). */
  noiseAmount: number;
  /** Pico máximo permitido (relativo ao pico sustentado) antes do limitador suave. */
  limitRatio: number;
  /** Compressão lenta da cauda: o ganho sobe com (pico sustentado / nível)^expoente. 0 desliga. */
  sustainExponent: number;
  /** Inarmonicidade alvo (cents) do 8º parcial em relação a 8x a fundamental. */
  stretchCents: number;
  dispersionStages: number;
  /** Tempo de decaimento (s, -60 dB) da fundamental em 82,41 Hz. */
  t60Ref: number;
  /** t60 ~ (82,41 / f) ^ expoente: graves duram mais. */
  t60Exponent: number;
  body: readonly BodyMode[];
  bodyMix: number;
  /** Estalo do dedo (ruído filtrado curto) e baque da caixa. */
  fingerTick: number;
  thump: number;
  outputLowpassHz: number;
  harmonics: Harmonics | null;
}

const BODY: readonly BodyMode[] = [
  { hz: 92, q: 7, gain: 0.55 },
  { hz: 185, q: 8, gain: 0.45 },
  { hz: 390, q: 5, gain: 0.3 },
  { hz: 780, q: 4, gain: 0.14 },
];

const NATURAL: Profile = {
  damping: 0.34,
  loopSmoothing: 0.3,
  attackSoftness: 0.7,
  pluckPosition: 0.2,
  noiseAmount: 0.35,
  limitRatio: 1.2,
  sustainExponent: 0.4,
  stretchCents: 4,
  dispersionStages: 1,
  t60Ref: 4.4,
  t60Exponent: 0.45,
  body: BODY,
  bodyMix: 0.7,
  fingerTick: 0.05,
  thump: 0.08,
  outputLowpassHz: 4500,
  harmonics: null,
};

const PROFILES: Record<Round1Id, Profile> = {
  natural: NATURAL,
  presence: {
    ...NATURAL,
    limitRatio: 1.15,
    sustainExponent: 0.45,
    harmonics: {
      firstHarmonicHz: 0,
      gains: [0.8, 0.6, 0.38],
      phases: [0.9, 1.8, 2.7],
      fundamentalKeep: 1,
      envelopeExponent: 0.85,
    },
  },
  phone: {
    ...NATURAL,
    limitRatio: 1.05,
    sustainExponent: 0.55,
    harmonics: {
      firstHarmonicHz: 200,
      gains: [1.4, 1.1, 0.8],
      phases: [0.9, 1.8, 2.7],
      fundamentalKeep: 0.25,
      envelopeExponent: 0.8,
    },
  },
};

const BASS_PROFILES: Record<Round2Id, BassProfile> = {
  bassRound: {
    pluckPosition: 0.2,
    combFloor: 0.35,
    slope: 0.9,
    fingerHz: 1500,
    fundamentalGain: 1,
    maxPartialDb: -1,
    shape: [
      { hz: 95, octaves: 0.45, db: 2 },
      { hz: 220, octaves: 0.8, db: 4 },
    ],
    t60Ref: 4.4,
    t60Exponent: 0.45,
    t60At1k: 0.25,
    decaySlope: 2.5,
    stretchCents: 2,
    beatAmount: 0.3,
    beatCents: 2.5,
    fingerTick: 0.03,
    limitRatio: 1.2,
    sustainExponent: 0.3,
  },
  bassWarm: {
    pluckPosition: 0.2,
    combFloor: 0.35,
    slope: 0.9,
    fingerHz: 1600,
    fundamentalGain: 1,
    maxPartialDb: -1,
    shape: [
      { hz: 110, octaves: 0.5, db: 2 },
      { hz: 280, octaves: 0.8, db: 4 },
    ],
    t60Ref: 4.4,
    t60Exponent: 0.45,
    t60At1k: 0.3,
    decaySlope: 2.5,
    stretchCents: 2,
    beatAmount: 0.3,
    beatCents: 2.5,
    fingerTick: 0.03,
    limitRatio: 1.15,
    sustainExponent: 0.35,
  },
  bassPhone: {
    pluckPosition: 0.2,
    combFloor: 0.35,
    slope: 0.8,
    fingerHz: 1800,
    fundamentalGain: 0.75,
    maxPartialDb: -2,
    shape: [{ hz: 260, octaves: 0.8, db: 7 }],
    t60Ref: 4.4,
    t60Exponent: 0.45,
    t60At1k: 0.25,
    decaySlope: 2.5,
    stretchCents: 2,
    beatAmount: 0.3,
    beatCents: 2.5,
    fingerTick: 0.03,
    limitRatio: 1.1,
    sustainExponent: 0.4,
  },
};

const PEAK = 0.85;

/**
 * Fator de ganho linear na reprodução para igualar o nível (RMS) ao do som atual: o som atual do
 * baixo é saturado (muito RMS para o mesmo pico) e o das cordas do violão tem pouco RMS. Medido
 * em `lowEndVariants.test.ts` (que falha se a calibração sair de +-2 dB).
 */
export const LOW_END_LEVEL_MATCH: Record<
  LowEndVariantId,
  { readonly bass: number; readonly guitar: number }
> = {
  current: { bass: 1, guitar: 1 },
  natural: { bass: 2.2, guitar: 0.43 },
  presence: { bass: 2.5, guitar: 0.52 },
  phone: { bass: 1.8, guitar: 0.4 },
  bassRound: { bass: 2.2, guitar: 0.43 },
  bassWarm: { bass: 2.2, guitar: 0.52 },
  bassPhone: { bass: 2.5, guitar: 0.4 },
};

/** Algumas notas do baixo/violão para a variante (< 200 Hz) usam a síntese nova; o resto, não. */
export function usesLowEndVariant(variant: LowEndVariantId, frequency: number): boolean {
  return variant !== 'current' && frequency < LOW_END_MAX_HZ;
}

/** O som que o app toca hoje (referência A/B). Mesmas chamadas do `webAudioEngine`. */
function renderCurrent(req: LowEndRequest): Float32Array<ArrayBuffer> {
  if (req.instrument === 'bass') {
    const samples = synthesizePluck(req.frequency, req.sampleRate, LOW_END_VOICE, {
      ...DEFAULT_SYNTH,
      duration: 4,
    });
    enhanceLowEnd(samples);
    return samples;
  }
  const index = req.stringIndex ?? 0;
  const voice = STRING_VOICES[index] ?? STRING_VOICES[0];
  if (voice === undefined) throw new Error('sem voz de corda');
  return synthesizePluck(req.frequency, req.sampleRate, voice, {
    ...DEFAULT_SYNTH,
    seed: index + 1,
  });
}

/**
 * Deslocamento inicial da corda: triângulo com o pico na posição do dedo (harmônicos ~ sen(k pi b) / k^2,
 * fundamental forte como numa corda real) mais ruído suavizado e filtrado em pente (aspereza do dedo).
 * A linha tem um período inteiro (duas vezes o comprimento da corda): o triângulo é espelhado.
 */
function excitation(
  length: number,
  position: number,
  softness: number,
  noiseAmount: number,
  rng: () => number,
): Float32Array<ArrayBuffer> {
  const line = new Float32Array(length);
  const half = length / 2;
  const peakAt = Math.max(1, position * half);
  for (let i = 0; i < length; i += 1) {
    const x = i < half ? i : length - i;
    line[i] = x < peakAt ? x / peakAt : Math.max(0, (half - x) / (half - peakAt));
  }
  const noise = new Float32Array(length);
  let smooth = 0;
  for (let i = 0; i < length; i += 1) {
    smooth = smooth * softness + (rng() * 2 - 1) * (1 - softness);
    noise[i] = smooth;
  }
  const comb = Math.max(1, Math.round(position * half));
  const rmsOf = (v: Float32Array): number => {
    let sum = 0;
    for (const x of v) sum += x * x;
    return Math.sqrt(sum / v.length) || 1;
  };
  const shaped = new Float32Array(length);
  for (let i = 0; i < length; i += 1)
    shaped[i] = (noise[i] ?? 0) - (i >= comb ? (noise[i - comb] ?? 0) : 0);
  const scale = (noiseAmount * rmsOf(line)) / rmsOf(shaped);
  let mean = 0;
  for (let i = 0; i < length; i += 1) {
    line[i] = (line[i] ?? 0) + (shaped[i] ?? 0) * scale;
    mean += line[i] ?? 0;
  }
  mean /= length;
  for (let i = 0; i < length; i += 1) line[i] = (line[i] ?? 0) - mean;
  return line;
}

/**
 * Inarmonicidade (cents) do 8º parcial para o coeficiente `d` do all-pass: o parcial n ressoa onde
 * w * (L + s * atraso(w)) = 2 pi n, com L fixado para que o 1º parcial caia na fundamental.
 */
function stretchOf(d: number, frequency: number, sampleRate: number, stages: number): number {
  const w1 = (2 * Math.PI * frequency) / sampleRate;
  const base = (2 * Math.PI) / w1 - stages * allpassDelay(d, w1);
  const n = 8;
  let w = n * w1;
  for (let i = 0; i < 40; i += 1) {
    const f = w * (base + stages * allpassDelay(d, w)) - 2 * Math.PI * n;
    const h = w * 1e-5;
    const df =
      ((w + h) * (base + stages * allpassDelay(d, w + h)) -
        (w - h) * (base + stages * allpassDelay(d, w - h))) /
      (2 * h);
    w -= f / df;
  }
  return 1200 * Math.log2(w / (n * w1));
}

/** Coeficiente do all-pass de dispersão (negativo: atrasa mais os graves) para o alvo em cents. */
function dispersionCoefficient(
  frequency: number,
  sampleRate: number,
  stages: number,
  targetCents: number,
): number {
  if (targetCents <= 0) return 0;
  let lo = -0.99;
  let hi = 0;
  for (let i = 0; i < 30; i += 1) {
    const mid = (lo + hi) / 2;
    if (stretchOf(mid, frequency, sampleRate, stages) > targetCents) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Karplus-Strong com dispersão (all-pass em cascata) e perdas por volta; devolve o sinal da linha. */
function renderString(
  frequency: number,
  sampleRate: number,
  profile: Profile,
  total: number,
  velocity: number,
  rng: () => number,
  jitter: readonly [number, number, number],
): Float32Array<ArrayBuffer> {
  const w = (2 * Math.PI * frequency) / sampleRate;
  const period = sampleRate / frequency;
  const a = profile.damping;
  const p = profile.loopSmoothing;
  const d = dispersionCoefficient(
    frequency,
    sampleRate,
    profile.dispersionStages,
    profile.stretchCents,
  );
  const stages = profile.dispersionStages;

  const loopDelay = period - averagerDelay(a, w) - onePoleDelay(p, w) - stages * allpassDelay(d, w);
  const length = Math.max(4, Math.round(loopDelay - 1));
  const frac = solveFractionalDelay(loopDelay - length, w);
  const apC = (1 - frac) / (1 + frac);

  // Dedo mais forte = mais brilho; variação sutil e fixa por nota nos parâmetros de excitação.
  const softness = Math.min(0.92, profile.attackSoftness + (1 - velocity) * 0.2 + jitter[0] * 0.03);
  const position = profile.pluckPosition + jitter[1] * 0.012;
  const line = excitation(length, position, softness, profile.noiseAmount * (0.5 + velocity), rng);

  const t60 = profile.t60Ref * (82.41 / frequency) ** profile.t60Exponent * (1 + jitter[2] * 0.04);
  const loopGain = 10 ** (-3 / (t60 * frequency));

  const out = new Float32Array(total);
  const dispersion = new Float64Array(stages * 2);
  let idx = 0;
  let prev = 0;
  let pole = 0;
  let apIn = 0;
  let apOut = 0;
  for (let n = 0; n < total; n += 1) {
    const sample = line[idx] ?? 0;
    out[n] = sample;
    const avg = (1 - a) * sample + a * prev;
    prev = sample;
    pole = (1 - p) * avg + p * pole;
    let v = pole * loopGain;
    for (let s = 0; s < stages; s += 1) {
      const xin = dispersion[s * 2] ?? 0;
      const yout = dispersion[s * 2 + 1] ?? 0;
      const y = d * v + xin - d * yout;
      dispersion[s * 2] = v;
      dispersion[s * 2 + 1] = y;
      v = y;
    }
    const ap = apC * v + apIn - apC * apOut;
    apIn = v;
    apOut = ap;
    line[idx] = ap;
    idx += 1;
    if (idx === length) idx = 0;
  }
  return out;
}

/**
 * Harmônicos 2..4 gerados da fase e da amplitude instantâneas da fundamental (quadratura pela
 * derivada): senoides puras, sem produtos de intermodulação, com envelope próprio.
 */
function synthesizeHarmonics(
  fundamental: Float32Array,
  frequency: number,
  sampleRate: number,
  harmonics: Harmonics,
): Float32Array<ArrayBuffer> {
  const w = (2 * Math.PI * frequency) / sampleRate;
  const n = fundamental.length;
  const env = new Float32Array(n);
  const c = new Float32Array(n);
  const s = new Float32Array(n);
  let reference = 0;
  for (let i = 1; i < n - 1; i += 1) {
    const x = fundamental[i] ?? 0;
    const q = -((fundamental[i + 1] ?? 0) - (fundamental[i - 1] ?? 0)) / (2 * w);
    const e = Math.sqrt(x * x + q * q);
    env[i] = e;
    reference = Math.max(reference, e);
    if (e > 1e-7) {
      c[i] = x / e;
      s[i] = q / e;
    }
  }
  const out = new Float32Array(n);
  const first = Math.max(2, Math.ceil(harmonics.firstHarmonicHz / frequency));
  const cosP = harmonics.phases.map((phase) => Math.cos(phase));
  const sinP = harmonics.phases.map((phase) => Math.sin(phase));
  const gains = harmonics.gains;
  const AMP_STEP = 16;
  let ampA = 0;
  let ampB = 0;
  for (let i = 0; i < n; i += 1) {
    const e = env[i] ?? 0;
    if (e <= 1e-7) continue;
    // Envelope elevado ao expoente: calculado a cada 16 amostras e interpolado (pow é caro).
    const phase = i % AMP_STEP;
    if (phase === 0 || i === 0) {
      ampA = reference * (e / reference) ** harmonics.envelopeExponent;
      const ahead = env[Math.min(n - 1, i + AMP_STEP)] ?? 0;
      ampB = reference * (ahead / reference) ** harmonics.envelopeExponent;
    }
    const amp = ampA + ((ampB - ampA) * phase) / AMP_STEP;
    const re1 = c[i] ?? 0;
    const im1 = s[i] ?? 0;
    let re = re1;
    let im = im1;
    for (let k = 1; k < first; k += 1) {
      const nr = re * re1 - im * im1;
      im = re * im1 + im * re1;
      re = nr;
    }
    let sum = 0;
    for (let h = 0; h < 3; h += 1) {
      sum += (gains[h] ?? 0) * ((cosP[h] ?? 1) * re - (sinP[h] ?? 0) * im);
      const nr = re * re1 - im * im1;
      im = re * im1 + im * re1;
      re = nr;
    }
    out[i] = amp * sum;
  }
  return out;
}

function renderNatural(variant: Round1Id, req: LowEndRequest): Float32Array<ArrayBuffer> {
  const profile = PROFILES[variant];
  const { frequency, sampleRate } = req;
  const velocity = Math.min(1, Math.max(0, req.velocity ?? 0.85));
  const seed = mulberry32(Math.round(frequency * 100) * 31 + 7);
  const jitter: [number, number, number] = [seed() * 2 - 1, seed() * 2 - 1, seed() * 2 - 1];
  const rng = mulberry32(Math.round(frequency * 100) + 4242);

  const t60 = profile.t60Ref * (82.41 / frequency) ** profile.t60Exponent;
  const duration = Math.min(5, Math.max(3.4, t60 * 0.8));
  const total = Math.max(1, Math.floor(duration * sampleRate));

  const dry = renderString(frequency, sampleRate, profile, total, velocity, rng, jitter);
  const dryPeak = peakOf(dry) || 1;

  let core: Float32Array<ArrayBuffer> = dry;
  let extra: Float32Array<ArrayBuffer> | null = null;
  if (profile.harmonics !== null) {
    const isolated = biquad(
      biquad(dry, 'bandpass', frequency, 2.5, sampleRate),
      'bandpass',
      frequency,
      2.5,
      sampleRate,
    );
    extra = synthesizeHarmonics(isolated, frequency, sampleRate, profile.harmonics);
    const drop = 1 - profile.harmonics.fundamentalKeep;
    if (drop > 0) {
      core = new Float32Array(total);
      for (let i = 0; i < total; i += 1) core[i] = (dry[i] ?? 0) - drop * (isolated[i] ?? 0);
    }
  }

  const mixed = new Float32Array(total);
  const inv = 1 / dryPeak;
  for (let i = 0; i < total; i += 1) mixed[i] = (core[i] ?? 0) * inv + (extra?.[i] ?? 0) * inv;
  for (const mode of profile.body) {
    const filtered = biquad(core, 'bandpass', mode.hz, mode.q, sampleRate);
    const scale = profile.bodyMix * mode.gain * inv;
    for (let i = 0; i < total; i += 1) mixed[i] = (mixed[i] ?? 0) + (filtered[i] ?? 0) * scale;
  }

  // Estalo do dedo (ruído passa-baixa, ~8 ms) e baque da caixa (~95 Hz, ~25 ms).
  const tickLength = Math.min(total, Math.floor(0.012 * sampleRate));
  const tickGain = profile.fingerTick * (0.4 + 0.6 * velocity);
  let tickLow = 0;
  for (let i = 0; i < tickLength; i += 1) {
    tickLow = tickLow * 0.82 + (rng() * 2 - 1) * 0.18;
    const env = Math.exp(-i / sampleRate / 0.004);
    mixed[i] = (mixed[i] ?? 0) + tickLow * env * tickGain * 3;
  }
  const thumpLength = Math.min(total, Math.floor(0.12 * sampleRate));
  for (let i = 0; i < thumpLength; i += 1) {
    const t = i / sampleRate;
    mixed[i] =
      (mixed[i] ?? 0) +
      Math.sin(2 * Math.PI * 95 * t) * Math.exp(-t / 0.025) * profile.thump * velocity;
  }

  const fadeIn = Math.max(1, Math.floor(0.003 * sampleRate));
  const fadeOut = Math.min(total, Math.floor(0.2 * sampleRate));
  for (let i = 0; i < Math.min(fadeIn, total); i += 1) mixed[i] = (mixed[i] ?? 0) * (i / fadeIn);
  for (let i = 0; i < fadeOut; i += 1)
    mixed[total - 1 - i] = (mixed[total - 1 - i] ?? 0) * (i / fadeOut);

  const result = biquad(mixed, 'lowpass', profile.outputLowpassHz, Math.SQRT1_2, sampleRate);
  shapeDynamics(result, sampleRate, frequency, profile.limitRatio, profile.sustainExponent);
  const scale = PEAK / (peakOf(result) || 1);
  for (let i = 0; i < total; i += 1) result[i] = (result[i] ?? 0) * scale;
  return result;
}

/** Gera as amostras (mono) de uma nota grave na variante pedida. Determinística. */
export function renderLowEnd(
  variant: LowEndVariantId,
  req: LowEndRequest,
): Float32Array<ArrayBuffer> {
  if (!(req.frequency > 0) || !(req.sampleRate > 0))
    throw new RangeError('frequência/taxa inválida');
  if (variant === 'current') return renderCurrent(req);
  if (variant === 'bassRound' || variant === 'bassWarm' || variant === 'bassPhone') {
    if (req.instrument === 'bass')
      return renderBass(BASS_PROFILES[variant], req.frequency, req.sampleRate, req.velocity);
    return renderNatural(ROUND2_SIBLING[variant], req);
  }
  return renderNatural(variant, req);
}
