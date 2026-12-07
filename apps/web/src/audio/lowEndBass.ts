import { peakOf, shapeDynamics } from './lowEndDynamics';
import { biquad } from './lowEndAnalysis';
import { mulberry32 } from './karplusStrong';

/**
 * Baixo (E1 A1 D2 G2), rodada 2 do F3-08: síntese modal (soma de parciais amortecidos).
 *
 * A rodada 1 usava Karplus-Strong com perda fixa por volta do laço. Em 41 Hz o laço dá só 41
 * voltas por segundo, então os agudos quase não perdiam nada (parciais 7..16 duravam tanto quanto
 * a fundamental, medido): é isso que soa metálico. Aqui cada parcial tem o seu decaimento em
 * segundos, função da frequência (agudos morrem em décimos de segundo, como numa corda de baixo
 * tocada com o dedo), amplitude inicial de corda puxada com o dedo (macia, sem pente de ruído) e
 * inarmonicidade mínima. As afinações são exatas (frequências escolhidas, não resultado de laço).
 */

export interface Bump {
  hz: number;
  /** Largura (desvio padrão) em oitavas. */
  octaves: number;
  db: number;
}

export interface BassProfile {
  /** Posição do dedo (fração do comprimento): define o pente de amplitudes iniciais. */
  pluckPosition: number;
  /** 0..1: quanto o pente da posição do dedo é "preenchido" (1 = sem pente). */
  combFloor: number;
  /** Amplitude inicial do parcial k ~ 1/k^slope (2 = deslocamento triangular). */
  slope: number;
  /** Frequência de corte (Hz) da maciez do dedo (6 dB/oitava) com velocity 0,85. */
  fingerHz: number;
  /** Multiplicador linear da fundamental (1 = mantém; <1 abre espaço para os harmônicos). */
  fundamentalGain: number;
  /** Teto (dB re fundamental) da amplitude inicial dos demais parciais: a fundamental domina sempre. */
  maxPartialDb: number;
  /** EQ suave (em oitavas) aplicada à amplitude dos parciais: sem ressonância que "toque". */
  shape: readonly Bump[];
  /** t60 (s) da fundamental em 82,41 Hz e como ele escala (graves duram mais). */
  t60Ref: number;
  t60Exponent: number;
  /** t60 (s) de um parcial de 1 kHz: quanto menor, mais rápido os agudos morrem. */
  t60At1k: number;
  /** Crescimento da perda com a frequência (2 = viscosa). */
  decaySlope: number;
  /** Inarmonicidade (cents) do 8º parcial. */
  stretchCents: number;
  /** Segundo modo (polarização) dos parciais >= 2: amplitude relativa e desafinação (cents). */
  beatAmount: number;
  beatCents: number;
  /** Estalo curto do dedo (ruído passa-baixa). */
  fingerTick: number;
  limitRatio: number;
  sustainExponent: number;
}

const PEAK = 0.85;
const MAX_PARTIAL_HZ = 4000;

function bumpDb(profile: BassProfile, hz: number): number {
  let db = 0;
  for (const b of profile.shape) {
    const x = Math.log2(hz / b.hz) / b.octaves;
    db += b.db * Math.exp(-0.5 * x * x);
  }
  return db;
}

interface Mode {
  hz: number;
  amplitude: number;
  decay: number;
  phase: number;
}

function planModes(
  profile: BassProfile,
  frequency: number,
  velocity: number,
  rng: () => number,
): Mode[] {
  const t60 = profile.t60Ref * (82.41 / frequency) ** profile.t60Exponent;
  const sigma0 = Math.log(1000) / t60;
  const sigma1k = Math.log(1000) / profile.t60At1k;
  const kappa = Math.max(0, sigma1k - sigma0) / 1000 ** profile.decaySlope;
  const stretch = (2 ** (profile.stretchCents / 600) - 1) / 64;
  const fingerHz = profile.fingerHz * (0.45 + 0.65 * velocity);
  const modes: Mode[] = [];
  for (let k = 1; k * frequency < MAX_PARTIAL_HZ; k += 1) {
    const hz = k * frequency * Math.sqrt((1 + stretch * k * k) / (1 + stretch));
    const pluck = Math.sin(k * Math.PI * profile.pluckPosition);
    // Piso no pente: o dedo é largo e a corda não tem buracos exatos no espectro (corda ideal tem).
    const comb = Math.sqrt(profile.combFloor + (1 - profile.combFloor) * pluck * pluck);
    const finger = 1 / Math.sqrt(1 + (hz / fingerHz) ** 2);
    const amplitude =
      (k === 1 ? profile.fundamentalGain : 1) *
      (comb / k ** profile.slope) *
      finger *
      10 ** (bumpDb(profile, hz) / 20);
    const decay = sigma0 + kappa * hz ** profile.decaySlope;
    const phase = k === 1 ? 0 : (rng() * 2 - 1) * 0.6;
    modes.push({ hz, amplitude, decay, phase });
    if (k >= 2 && profile.beatAmount > 0) {
      const cents = profile.beatCents * (0.6 + 0.8 * rng()) * (rng() < 0.5 ? -1 : 1);
      modes.push({
        hz: hz * 2 ** (cents / 1200),
        amplitude: amplitude * profile.beatAmount,
        decay: decay * 1.1,
        phase: rng() * 2 * Math.PI,
      });
    }
  }
  const first = modes[0]?.amplitude ?? 1;
  const ceiling = first * 10 ** (profile.maxPartialDb / 20);
  for (const m of modes.slice(1))
    m.amplitude = m.amplitude / (1 + (m.amplitude / ceiling) ** 4) ** 0.25;
  return modes;
}

/** Soma de senoides amortecidas por rotação complexa (sem sin/exp por amostra). */
function renderModes(modes: readonly Mode[], sampleRate: number, total: number): Float32Array {
  const reference = modes.reduce((max, m) => Math.max(max, m.amplitude), 0) || 1;
  const out = new Float64Array(total);
  for (const m of modes) {
    if (m.amplitude < reference * 1e-3) continue;
    const length = Math.min(
      total,
      Math.ceil((Math.log(m.amplitude / (reference * 1e-4)) / m.decay) * sampleRate),
    );
    const w = (2 * Math.PI * m.hz) / sampleRate;
    const c = Math.cos(w);
    const s = Math.sin(w);
    const d = Math.exp(-m.decay / sampleRate);
    let re = Math.cos(m.phase);
    let im = Math.sin(m.phase);
    let amp = m.amplitude;
    for (let i = 0; i < length; i += 1) {
      out[i] = (out[i] ?? 0) + amp * im;
      const nr = re * c - im * s;
      im = re * s + im * c;
      re = nr;
      amp *= d;
    }
  }
  return Float32Array.from(out);
}

export function renderBass(
  profile: BassProfile,
  frequency: number,
  sampleRate: number,
  velocityIn = 0.85,
): Float32Array<ArrayBuffer> {
  const velocity = Math.min(1, Math.max(0, velocityIn));
  const rng = mulberry32(Math.round(frequency * 100) * 31 + 11);
  const t60 = profile.t60Ref * (82.41 / frequency) ** profile.t60Exponent;
  const duration = Math.min(5, Math.max(3.4, t60 * 0.8));
  const total = Math.max(1, Math.floor(duration * sampleRate));

  const modes = planModes(profile, frequency, velocity, rng);
  const mixed = new Float32Array(renderModes(modes, sampleRate, total));
  const reference = peakOf(mixed) || 1;

  const tickLength = Math.min(total, Math.floor(0.012 * sampleRate));
  const tickGain = profile.fingerTick * (0.4 + 0.6 * velocity) * reference * 3;
  let low = 0;
  for (let i = 0; i < tickLength; i += 1) {
    low = low * 0.9 + (rng() * 2 - 1) * 0.1;
    mixed[i] = (mixed[i] ?? 0) + low * Math.exp(-i / sampleRate / 0.004) * tickGain;
  }

  const fadeIn = Math.max(1, Math.floor(0.003 * sampleRate));
  const fadeOut = Math.min(total, Math.floor(0.2 * sampleRate));
  for (let i = 0; i < Math.min(fadeIn, total); i += 1) mixed[i] = (mixed[i] ?? 0) * (i / fadeIn);
  for (let i = 0; i < fadeOut; i += 1)
    mixed[total - 1 - i] = (mixed[total - 1 - i] ?? 0) * (i / fadeOut);

  const result = biquad(mixed, 'lowpass', 3000, Math.SQRT1_2, sampleRate);
  shapeDynamics(result, sampleRate, frequency, profile.limitRatio, profile.sustainExponent);
  const scale = PEAK / (peakOf(result) || 1);
  for (let i = 0; i < total; i += 1) result[i] = (result[i] ?? 0) * scale;
  return result;
}
