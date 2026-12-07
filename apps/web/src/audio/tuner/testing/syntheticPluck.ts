/**
 * Apoio de teste (fora do bundle): corda dedilhada sintética "realista" e simulação do
 * pipeline microfone -> WindowAnalyzer -> TunerTracker. Não importar do código de produção.
 *
 * Modelo: série harmônica com leve inarmonicidade e decaimento por parcial (agudos morrem
 * antes), ataque inarmônico (rajada de ruído + parciais fora da série nos primeiros ~50 ms),
 * silêncio de fundo antes do toque, filtro passa-altas do microfone do celular e ruído.
 */
import { detectPitch } from '../pitch';
import { TunerTracker, type TrackerOptions, type TunerState } from '../tuning';
import { WindowAnalyzer, type WindowAnalyzerOptions } from '../windowAnalyzer';

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a * 1664525 + 1013904223) >>> 0;
    return a / 4294967296;
  };
}

const gauss = (r: () => number): number =>
  Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

export interface PluckSpec {
  f0: number;
  sampleRate: number;
  /** Pico da parte tonal (0..1) logo após o toque; o ataque soma por cima. */
  level?: number;
  /** Silêncio (só ruído de fundo) antes do toque. */
  leadSec?: number;
  /** Duração do som depois do toque. */
  ringSec?: number;
  /** Frequência de corte do passa-altas de 2ª ordem do microfone (0 = sem filtro). */
  highPassHz?: number;
  /** Ordem do passa-altas em seções biquad (1 = 12 dB/oit., 2 = 24 dB/oit.). */
  highPassSections?: 1 | 2;
  /** RMS do ruído de fundo (gaussiano branco). */
  noiseRms?: number;
  /** Intensidade do ataque inarmônico (0 = nenhum). */
  attack?: number;
  /** Coeficiente de inarmonicidade B (f_k = k f0 sqrt(1 + B k^2)). */
  inharmonicity?: number;
  /** Substitui as amplitudes dos primeiros parciais (casos extremos). */
  amps?: readonly number[];
  /**
   * Glide de afinação depois do toque (tensão da corda grave): o desvio vai de `fromCents` a
   * `toCents` com constante de tempo `tauSec` (exponencial). Soma-se ao `f0` informado.
   */
  /** Multiplica o tempo de decaimento dos parciais (corda que sustenta mais; padrão 1). */
  decayScale?: number;
  glide?: { fromCents: number; toCents: number; tauSec: number };
  seed?: number;
}

/** Amplitudes relativas e T60 (s) dos 14 primeiros parciais, conforme o registro da corda. */
function partials(f0: number): { amp: number; decaySec: number }[] {
  const bass = f0 < 130;
  const out: { amp: number; decaySec: number }[] = [];
  for (let k = 1; k <= 14; k += 1) {
    // Graves: o 2º/3º parciais dominam; agudos: fundamental forte.
    const amp = bass
      ? [0.7, 1, 0.85, 0.55, 0.45, 0.32, 0.25, 0.2, 0.15, 0.12, 0.09, 0.07, 0.05, 0.04][k - 1]
      : [1, 0.55, 0.4, 0.22, 0.14, 0.09, 0.06, 0.04, 0.03, 0.02, 0.015, 0.01, 0.008, 0.006][k - 1];
    const base = bass ? 9 : 5;
    out.push({ amp: amp ?? 0, decaySec: base / (1 + 0.45 * (k - 1)) });
  }
  return out;
}

function highPass(x: Float32Array, fc: number, sampleRate: number): Float32Array {
  const w0 = (2 * Math.PI * fc) / sampleRate;
  const q = Math.SQRT1_2;
  const alpha = Math.sin(w0) / (2 * q);
  const c = Math.cos(w0);
  const b0 = (1 + c) / 2;
  const b1 = -(1 + c);
  const b2 = (1 + c) / 2;
  const a0 = 1 + alpha;
  const a1 = -2 * c;
  const a2 = 1 - alpha;
  const y = new Float32Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i += 1) {
    const xi = x[i] ?? 0;
    const yi = (b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = yi;
    y[i] = yi;
  }
  return y;
}

export interface Pluck {
  samples: Float32Array;
  /** Índice da primeira amostra do toque. */
  onset: number;
}

export function synthesizeMicPluck(spec: PluckSpec): Pluck {
  const sr = spec.sampleRate;
  const level = spec.level ?? 0.15;
  const lead = Math.floor((spec.leadSec ?? 0.25) * sr);
  const ring = Math.floor((spec.ringSec ?? 2.3) * sr);
  const total = lead + ring;
  const r = rng(spec.seed ?? 1);
  const B = spec.inharmonicity ?? (spec.f0 < 130 ? 1.5e-4 : 6e-5);
  const attack = spec.attack ?? 1;
  const parts = partials(spec.f0).map((p, i) => ({
    ...p,
    amp: spec.amps?.[i] ?? (spec.amps ? p.amp * 0.5 ** (i - spec.amps.length + 1) : p.amp),
  }));
  const phases = parts.map(() => r() * 2 * Math.PI);
  const x = new Float32Array(total);

  // Parciais fora da série (modos do corpo/ataque), curtos.
  const attackPartials = [1.37, 2.61, 3.43, 5.83, 7.2].map((m) => ({
    f: spec.f0 * m * (1 + 0.04 * (r() - 0.5)),
    ph: r() * 2 * Math.PI,
  }));

  // Parciais por recorrência (rotação complexa x decaimento): evita sin/exp por amostra.
  const osc = parts.flatMap((p, idx) => {
    const k = idx + 1;
    const f = k * spec.f0 * Math.sqrt(1 + B * k * k);
    if (f > sr * 0.45) return [];
    const ph = phases[idx] ?? 0;
    const decay = Math.exp(-6.9 / (p.decaySec * (spec.decayScale ?? 1) * sr));
    const w = (2 * Math.PI * f) / sr;
    return [
      {
        re: p.amp * Math.cos(ph),
        im: p.amp * Math.sin(ph),
        w,
        decay,
        cr: Math.cos(w) * decay,
        ci: Math.sin(w) * decay,
      },
    ];
  });
  const atk = attackPartials.map((ap) => ({
    re: 0.35 * Math.cos(ap.ph),
    im: 0.35 * Math.sin(ap.ph),
    cr: Math.cos((2 * Math.PI * ap.f) / sr),
    ci: Math.sin((2 * Math.PI * ap.f) / sr),
  }));
  const atkEnv = Math.exp(-1 / (0.018 * sr));
  let env = 1;
  let tonalPeak = 0;
  const glide = spec.glide;
  for (let i = 0; i < ring; i += 1) {
    let v = 0;
    const ratio = glide
      ? 2 **
        ((glide.toCents + (glide.fromCents - glide.toCents) * Math.exp(-i / (glide.tauSec * sr))) /
          1200)
      : 1;
    for (const o of osc) {
      if (glide) {
        o.cr = Math.cos(o.w * ratio) * o.decay;
        o.ci = Math.sin(o.w * ratio) * o.decay;
      }
      v += o.im;
      const re = o.re * o.cr - o.im * o.ci;
      o.im = o.re * o.ci + o.im * o.cr;
      o.re = re;
    }
    tonalPeak = Math.max(tonalPeak, Math.abs(v));
    if (attack > 0 && env > 1e-4) {
      let a = 0;
      for (const o of atk) {
        a += o.im;
        const re = o.re * o.cr - o.im * o.ci;
        o.im = o.re * o.ci + o.im * o.cr;
        o.re = re;
      }
      a += 0.6 * gauss(r);
      v += attack * env * a;
      env *= atkEnv;
    }
    x[lead + i] = v;
  }
  // Normaliza o pico da parte tonal (sem o ataque) para `level`.
  const gain = tonalPeak > 0 ? level / tonalPeak : 1;
  for (let i = 0; i < x.length; i += 1) x[i] = (x[i] ?? 0) * gain;

  let y: Float32Array = x;
  if (spec.highPassHz && spec.highPassHz > 0) {
    y = highPass(y, spec.highPassHz, sr);
    if (spec.highPassSections === 2) y = highPass(y, spec.highPassHz, sr);
  }
  const noise = spec.noiseRms ?? 0.003;
  for (let i = 0; i < y.length; i += 1) y[i] = (y[i] ?? 0) + noise * gauss(r);
  return { samples: y, onset: lead };
}

export interface RawReading {
  /** Tempo em s a partir do toque (negativo = antes). */
  t: number;
  frequency: number | null;
  clarity: number | null;
  /** RMS da janela analisada (0..1), como o worklet reporta. */
  rms: number;
}

/** Alimenta o WindowAnalyzer com blocos de 128 amostras, como o worklet. */
export function runAnalyzer(
  pluck: Pluck,
  sampleRate: number,
  analyzer: WindowAnalyzerOptions = {},
): RawReading[] {
  const wa = new WindowAnalyzer(sampleRate, analyzer);
  const out: RawReading[] = [];
  const { samples, onset } = pluck;
  for (let i = 0; i + 128 <= samples.length; i += 128) {
    const res = wa.push(samples.subarray(i, i + 128));
    if (res)
      out.push({
        t: (i + 128 - onset) / sampleRate,
        frequency: res.reading?.frequency ?? null,
        clarity: res.reading?.clarity ?? null,
        rms: res.rms,
      });
  }
  return out;
}

export interface RunMetrics {
  /** Leituras do detector com som presente (t entre 0 e `windowSec`). */
  readings: number;
  nullRate: number;
  /** Fração das leituras não nulas a ~1 oitava (±150 cents) do alvo. */
  octaveErrorRate: number;
  /** Fração das leituras não nulas fora do alvo e fora de oitava. */
  otherErrorRate: number;
  /** Desvio padrão (cents) das leituras corretas (|erro| <= 50). */
  jitterCents: number;
  /** Idem, só no sustain (0,3 s a `windowSec`), sem o ataque. */
  sustainJitterCents: number;
  /** Erro médio absoluto (cents) das leituras corretas. */
  meanAbsCents: number;
  tracker: TrackerMetrics;
}

export interface TrackerMetrics {
  /** Quadros em que o tracker mostra nota (não nulo). */
  shown: number;
  /** Mostrando a corda errada ou nota errada (fração dos quadros mostrados). */
  wrongStringRate: number;
  /** Vezes em que o mostrador apaga (de nota para nada) com som presente. */
  blanks: number;
  /** Vezes em que a corda alvo mostrada muda. */
  stringFlips: number;
  /** Desvio padrão (cents) do valor exibido, quando correto. */
  shownJitterCents: number;
  /** Erro máximo absoluto exibido (cents) contra a frequência gerada, com a corda certa. */
  shownMaxAbsCents: number;
  /** Tempo (s) até a primeira leitura exibida correta e estável. */
  timeToShow: number | null;
}

/** Ruído leitura a leitura: desvio padrão das diferenças consecutivas / raiz de 2 (ignora deriva lenta). */
const stepJitter = (v: number[]): number => {
  const d: number[] = [];
  for (let i = 1; i < v.length; i += 1) d.push((v[i] ?? 0) - (v[i - 1] ?? 0));
  return std(d) / Math.SQRT2;
};

const std = (v: number[]): number => {
  if (v.length < 2) return 0;
  const m = v.reduce((a, b) => a + b, 0) / v.length;
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length);
};

export interface EvaluateSpec {
  /** Frequência exata gerada (inclui desafinação intencional). */
  trueHz: number;
  /** Corda esperada (1..6). */
  stringNumber: number;
  /** Janela de avaliação em s a partir do toque. */
  windowSec?: number;
  tracker?: TrackerOptions;
  /** Fábrica alternativa de tracker (para comparar antes/depois). */
  makeTracker?: () => { push(f: number | null, rms?: number): TunerState | null };
}

const centsErr = (f: number, target: number): number => 1200 * Math.log2(f / target);

export function evaluate(readings: RawReading[], spec: EvaluateSpec): RunMetrics {
  const windowSec = spec.windowSec ?? 1.2;
  const live = readings.filter((r) => r.t > 0 && r.t <= windowSec);
  const nonNull = live.filter((r) => r.frequency !== null);
  let octave = 0;
  let other = 0;
  const good: number[] = [];
  const sustain: number[] = [];
  for (const r of nonNull) {
    const c = centsErr(r.frequency ?? 1, spec.trueHz);
    const oct = Math.abs(c - 1200 * Math.round(c / 1200));
    if (Math.abs(c) <= 50) {
      good.push(c);
      if (r.t > 0.3) sustain.push(c);
    } else if (Math.round(c / 1200) !== 0 && oct <= 150) octave += 1;
    else other += 1;
  }

  const tracker = spec.makeTracker
    ? spec.makeTracker()
    : new TunerTracker({ target: 'auto', ...(spec.tracker ?? {}) });
  const shownCents: number[] = [];
  let shown = 0;
  let wrong = 0;
  let blanks = 0;
  let flips = 0;
  let prevShown = false;
  let prevString: number | null = null;
  let maxAbs = 0;
  let timeToShow: number | null = null;
  for (const r of readings) {
    const st = tracker.push(r.frequency, r.rms);
    if (r.t <= 0 || r.t > windowSec) continue;
    if (st) {
      shown += 1;
      const num = st.targetString?.number ?? null;
      const correct = num === spec.stringNumber;
      if (!correct) wrong += 1;
      else {
        shownCents.push(centsErr(st.frequency, spec.trueHz));
        maxAbs = Math.max(maxAbs, Math.abs(centsErr(st.frequency, spec.trueHz)));
        timeToShow ??= r.t;
      }
      if (prevString !== null && num !== null && num !== prevString) flips += 1;
      prevString = num;
    } else if (prevShown) blanks += 1;
    prevShown = st !== null;
  }
  return {
    readings: live.length,
    nullRate: live.length === 0 ? 0 : 1 - nonNull.length / live.length,
    octaveErrorRate: nonNull.length === 0 ? 0 : octave / nonNull.length,
    otherErrorRate: nonNull.length === 0 ? 0 : other / nonNull.length,
    jitterCents: stepJitter(good),
    sustainJitterCents: stepJitter(sustain),
    meanAbsCents: good.length === 0 ? 0 : good.reduce((a, b) => a + Math.abs(b), 0) / good.length,
    tracker: {
      shown,
      wrongStringRate: shown === 0 ? 0 : wrong / shown,
      blanks,
      stringFlips: flips,
      shownJitterCents: std(shownCents),
      shownMaxAbsCents: maxAbs,
      timeToShow,
    },
  };
}

/** Atalho: uma passada completa de detector (ou outra função de leitura) sobre um toque. */
export function runDetectorOnly(pluck: Pluck, sampleRate: number, frame = 4096, hop = 2048) {
  const out: RawReading[] = [];
  for (let end = frame; end <= pluck.samples.length; end += hop) {
    const r = detectPitch(pluck.samples.subarray(end - frame, end), sampleRate);
    out.push({
      t: (end - pluck.onset) / sampleRate,
      frequency: r?.frequency ?? null,
      clarity: r?.clarity ?? null,
      rms: 0,
    });
  }
  return out;
}
