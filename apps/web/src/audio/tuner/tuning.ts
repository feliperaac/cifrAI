/** Utilitários puros do afinador: nota, cents, corda alvo, estabilização. */

import { AttackGate, type AttackGateOptions } from './attackGate';
import { A4_HZ, clampA4 } from './referencePitch';

export { A4_HZ, A4_MAX_HZ, A4_MIN_HZ, clampA4 } from './referencePitch';
export const DEFAULT_TOLERANCE_CENTS = 5;

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export interface GuitarString {
  /** 6 = Mi grave ... 1 = Mi agudo. */
  number: number;
  /** 0 = 6ª ... 5 = 1ª (mesma ordem de STANDARD_TUNING_HZ). */
  index: number;
  note: string;
  midi: number;
  /** Frequência exata (A4 = 440), sem arredondar. */
  frequency: number;
}

export const midiToFrequency = (midi: number, a4 = A4_HZ): number => a4 * 2 ** ((midi - 69) / 12);

export const centsBetween = (frequency: number, target: number): number =>
  1200 * Math.log2(frequency / target);

export const noteName = (midi: number): string =>
  `${NOTE_NAMES[((midi % 12) + 12) % 12] ?? '?'}${Math.floor(midi / 12) - 1}`;

/** E2 A2 D3 G3 B3 E4. */
export const STANDARD_STRINGS: readonly GuitarString[] = [40, 45, 50, 55, 59, 64].map(
  (midi, index) => ({
    number: 6 - index,
    index,
    note: noteName(midi),
    midi,
    frequency: midiToFrequency(midi),
  }),
);

/**
 * 'bass' = baixo de 4 cordas (id e comportamento inalterados), 'bass5' = 5 cordas (B0 E1 A1 D2 G2),
 * 'bass6' = 6 cordas (B0 E1 A1 D2 G2 C3). Numeração do baixo: n..1 da mais grave (n-ésima) à
 * mais aguda (1ª), como na guitarra; ex.: bass5 = 5ª B0, 4ª E1, 3ª A1, 2ª D2, 1ª G2.
 */
export type InstrumentId = 'guitar' | 'bass' | 'bass5' | 'bass6';

export const BASS_INSTRUMENT_IDS: readonly InstrumentId[] = ['bass', 'bass5', 'bass6'];
/** Baixo de qualquer número de cordas (afinador de 12ª casa, tom 'lowEnd' etc.). */
export const isBassInstrument = (id: InstrumentId): boolean => BASS_INSTRUMENT_IDS.includes(id);

export interface Instrument {
  id: InstrumentId;
  /** Cordas da mais grave (index 0) à mais aguda; `number` segue a numeração do instrumento. */
  strings: readonly GuitarString[];
  /** Faixa do detector para as cordas SOLTAS (Hz). Ver `detectionRange`. */
  minFrequency: number;
  maxFrequency: number;
}

const buildStrings = (midis: readonly number[]): GuitarString[] =>
  midis.map((midi, index) => ({
    number: midis.length - index,
    index,
    note: noteName(midi),
    midi,
    frequency: midiToFrequency(midi),
  }));

/**
 * Instrumentos suportados (afinação padrão, A4 = 440).
 * - guitar: E2 A2 D3 G3 B3 E4 (6ª..1ª); faixa 70..1000 Hz (igual ao padrão do detector).
 * - bass: E1 A1 D2 G2 (4ª..1ª) = 41,20 55,00 73,42 98,00 Hz; detector a partir de 33 Hz.
 * - bass5: B0 E1 A1 D2 G2 (5ª..1ª); B0 = 30,87 Hz; detector a partir de 25 Hz (janela 5120 a 48 kHz).
 * - bass6: B0 E1 A1 D2 G2 C3 (6ª..1ª); C3 = 130,81 Hz; mesma faixa do bass5.
 */
export const INSTRUMENTS: Readonly<Record<InstrumentId, Instrument>> = {
  guitar: { id: 'guitar', strings: STANDARD_STRINGS, minFrequency: 70, maxFrequency: 1000 },
  bass: {
    id: 'bass',
    strings: buildStrings([28, 33, 38, 43]),
    minFrequency: 33,
    maxFrequency: 600,
  },
  bass5: {
    id: 'bass5',
    strings: buildStrings([23, 28, 33, 38, 43]),
    minFrequency: 25,
    maxFrequency: 600,
  },
  bass6: {
    id: 'bass6',
    strings: buildStrings([23, 28, 33, 38, 43, 48]),
    minFrequency: 25,
    maxFrequency: 600,
  },
};

export const BASS_STRINGS: readonly GuitarString[] = INSTRUMENTS.bass.strings;
export const BASS5_STRINGS: readonly GuitarString[] = INSTRUMENTS.bass5.strings;
export const BASS6_STRINGS: readonly GuitarString[] = INSTRUMENTS.bass6.strings;

/** 'open' = corda solta; 'twelfth' = corda pressionada na 12ª casa (soa 1 oitava acima, alvo = 2x). */
export type FretMode = 'open' | 'twelfth';
export const fretMultiplier = (fret: FretMode): number => (fret === 'twelfth' ? 2 : 1);

/**
 * Faixa de detecção para um instrumento e modo de casa: a do instrumento escalada pelo
 * multiplicador (baixo, 12ª casa: 66..1200 Hz). O limite grave do violão fica em 70 Hz (aberta).
 */
export function detectionRange(
  instrument: Instrument,
  fret: FretMode = 'open',
): { minFrequency: number; maxFrequency: number } {
  const m = fretMultiplier(fret);
  return { minFrequency: instrument.minFrequency * m, maxFrequency: instrument.maxFrequency * m };
}

export interface NearestNote {
  note: string;
  midi: number;
  frequency: number;
  /** Desvio da nota temperada mais próxima, -50..+50. */
  cents: number;
}

export function nearestNote(frequency: number, a4 = A4_HZ): NearestNote {
  const midi = Math.round(69 + 12 * Math.log2(frequency / a4));
  const target = midiToFrequency(midi, a4);
  return { note: noteName(midi), midi, frequency: target, cents: centsBetween(frequency, target) };
}

/** Corda mais próxima em cents; `null` se estiver além de `maxCents` de todas (ruído/outra nota). */
export function nearestString(
  frequency: number,
  maxCents = 300,
  strings: readonly GuitarString[] = STANDARD_STRINGS,
  multiplier = 1,
): GuitarString | null {
  let best: GuitarString | null = null;
  let bestDistance = Infinity;
  for (const s of strings) {
    const d = Math.abs(centsBetween(frequency, s.frequency * multiplier));
    if (d < bestDistance) {
      best = s;
      bestDistance = d;
    }
  }
  return bestDistance <= maxCents ? best : null;
}

export const isInTune = (cents: number, tolerance = DEFAULT_TOLERANCE_CENTS): boolean =>
  Math.abs(cents) <= tolerance;

/** Reduz um desvio quase igual a ±1 oitava (erro típico de detector) ao desvio dentro da oitava alvo. */
export function foldOctave(cents: number, window = 150): { cents: number; folded: boolean } {
  for (const shift of [-2400, -1200, 1200, 2400]) {
    if (Math.abs(cents - shift) <= window) return { cents: cents - shift, folded: true };
  }
  return { cents, folded: false };
}

export interface TunerState {
  /** Frequência suavizada (Hz). */
  frequency: number;
  /** Nota cromática mais próxima (ex.: "E2"). */
  note: string;
  /** Corda alvo (auto: mais próxima; manual: a escolhida). */
  targetString: GuitarString | null;
  /** Desvio em relação à corda alvo (ou à nota mais próxima se não houver alvo). */
  cents: number;
  inTune: boolean;
  /** Leitura estava uma oitava fora da corda manual e foi dobrada. */
  octaveFolded: boolean;
  /** Frequência-alvo efetiva (corda solta x multiplicador da casa), Hz; null sem corda alvo. */
  targetFrequency: number | null;
}

export interface TrackerOptions {
  /** 'auto' ou número da corda (1..6 violão; baixo 1..4, bass5 1..5, bass6 1..6). */
  target?: 'auto' | number;
  /** Instrumento (padrão: violão). Auto escolhe a corda mais próxima DESTE instrumento. */
  instrument?: InstrumentId;
  /** 'open' (padrão) ou 'twelfth': alvo = 2x a corda solta; cents são medidos contra ele. */
  fret?: FretMode;
  toleranceCents?: number;
  /** Leituras na mediana. */
  window?: number;
  /** Leituras nulas seguidas que encerram a nota (a UI volta a "toque uma corda"). */
  releaseAfter?: number;
  /** Leitura a mais de tantos cents da mediana é descartada como outlier (quando há histórico). */
  outlierCents?: number;
  /** Leituras úteis mínimas antes de mostrar algo. */
  minReadings?: number;
  /** Leituras coerentes seguidas para aceitar uma nota nova (troca de corda). */
  switchAfter?: number;
  /**
   * Leituras coerentes seguidas para aceitar um salto de ~oitava/12ª (ambíguo: erro típico do
   * detector). Mais exigente que `switchAfter`; enquanto isso a última nota fica na tela.
   */
  octaveCommit?: number;
  /** Frequência de referência do lá central (430..450 Hz). */
  a4Hz?: number;
  /** Tratamento do ataque da palhetada (só age quando `push` recebe o RMS). */
  attack?: AttackGateOptions;
}

/**
 * Salto de ~1 oitava (1200), 12ª (1902, 3º harmônico) ou 2 oitavas: o detector trocou de
 * harmônico, quase nunca é outra corda de verdade (cordas soltas não distam 1 oitava).
 */
export function isHarmonicJump(cents: number, window = 100): boolean {
  const abs = Math.abs(cents);
  return [1200, 1902, 2400].some((shift) => Math.abs(abs - shift) <= window);
}

/**
 * Estabiliza leituras ruidosas: mediana em log-frequência, rejeição de outliers,
 * histerese no estado "afinado" (entra em ±tol, sai em ±1,6·tol) e segura a última nota por
 * `releaseAfter` leituras nulas, para o ponteiro não piscar entre batidas da corda.
 */
export class TunerTracker {
  private readonly opts: Required<Omit<TrackerOptions, 'attack'>>;
  private readonly gate: AttackGate;
  private history: number[] = [];
  /** Leituras seguidas longe da mediana (candidatas a nota nova), em log2(Hz). */
  private pending: number[] = [];
  private misses = 0;
  private wasInTune = false;
  private last: TunerState | null = null;

  constructor(options: TrackerOptions = {}) {
    this.opts = {
      target: 'auto',
      instrument: 'guitar',
      fret: 'open',
      toleranceCents: DEFAULT_TOLERANCE_CENTS,
      window: 5,
      releaseAfter: 6,
      outlierCents: 60,
      minReadings: 3,
      switchAfter: 3,
      octaveCommit: 6,
      a4Hz: A4_HZ,
      ...options,
    };
    this.opts.a4Hz = clampA4(this.opts.a4Hz);
    this.gate = new AttackGate(options.attack);
  }

  /** Troca a referência A4 sem perder o histórico; a próxima leitura já usa os novos alvos. */
  setReferencePitch(a4Hz: number): void {
    this.opts.a4Hz = clampA4(a4Hz);
    this.wasInTune = false;
    if (this.history.length >= this.opts.minReadings) {
      this.last = this.evaluate(2 ** median(this.history));
    }
  }

  setTarget(target: 'auto' | number): void {
    this.opts.target = target;
    this.reset();
  }

  /** Troca instrumento e/ou modo de casa (zera o histórico). A corda manual volta para 'auto'. */
  configure(config: { instrument?: InstrumentId; fret?: FretMode }): void {
    if (config.instrument !== undefined) this.opts.instrument = config.instrument;
    if (config.fret !== undefined) this.opts.fret = config.fret;
    this.opts.target = 'auto';
    this.reset();
  }

  reset(): void {
    this.history = [];
    this.pending = [];
    this.misses = 0;
    this.wasInTune = false;
    this.last = null;
  }

  /** Dentro do trecho ignorado após uma palhetada (a UI pode mostrar "ouvindo" se não há nota). */
  get settling(): boolean {
    return this.gate.settling;
  }

  /**
   * `frequency` = leitura do detector, ou `null` para silêncio/ruído. `rms` (volume da janela)
   * liga o tratamento do ataque: leituras logo após uma subida brusca de volume são ignoradas e
   * a última nota continua na tela (ou nada, se ainda não havia nota).
   */
  push(frequency: number | null, rms?: number): TunerState | null {
    const settling = rms !== undefined && this.gate.push(rms);
    if (frequency === null) {
      this.misses += 1;
      if (this.misses >= this.opts.releaseAfter) this.reset();
      return this.last;
    }
    this.misses = 0;
    if (settling) return this.last;
    const logHz = Math.log2(frequency);
    if (this.history.length >= this.opts.minReadings) {
      const med = median(this.history);
      if (Math.abs(1200 * (logHz - med)) > this.opts.outlierCents)
        return this.handleFarReading(logHz, med);
      this.pending = [];
    }
    this.history.push(logHz);
    if (this.history.length > this.opts.window) this.history.shift();
    if (this.history.length < this.opts.minReadings) return this.last;

    const smoothed = 2 ** median(this.history);
    this.last = this.evaluate(smoothed);
    return this.last;
  }

  /**
   * Leitura longe da mediana. Não zera o histórico nem apaga a tela: guarda como candidata e só
   * troca de nota depois de `switchAfter` leituras coerentes entre si (`octaveCommit` se o salto
   * for de oitava/12ª). Até lá a última nota continua exibida: uma leitura alternando entre
   * oitavas não faz mais a tela piscar, e uma troca real de corda demora ~0,13 s a mais.
   */
  private handleFarReading(logHz: number, med: number): TunerState | null {
    const coherent =
      this.pending.length > 0 &&
      Math.abs(1200 * (logHz - median(this.pending))) <= this.opts.outlierCents;
    this.pending = coherent ? [...this.pending, logHz] : [logHz];
    const jump = 1200 * (median(this.pending) - med);
    const needed = isHarmonicJump(jump) ? this.opts.octaveCommit : this.opts.switchAfter;
    if (this.pending.length < needed) return this.last;
    this.history = this.pending.slice(-this.opts.window);
    this.pending = [];
    this.wasInTune = false;
    this.last = this.evaluate(2 ** median(this.history));
    return this.last;
  }

  private evaluate(frequency: number): TunerState {
    const { target } = this.opts;
    const strings = INSTRUMENTS[this.opts.instrument].strings;
    const a4 = this.opts.a4Hz;
    const multiplier = fretMultiplier(this.opts.fret) * (a4 / A4_HZ);
    let string: GuitarString | null;
    let cents: number;
    let octaveFolded = false;
    if (target === 'auto') {
      string = nearestString(frequency, 300, strings, multiplier);
      cents = string
        ? centsBetween(frequency, string.frequency * multiplier)
        : nearestNote(frequency, a4).cents;
    } else {
      string = strings.find((s) => s.number === target) ?? null;
      const raw = string
        ? centsBetween(frequency, string.frequency * multiplier)
        : nearestNote(frequency, a4).cents;
      const folded = foldOctave(raw);
      cents = folded.cents;
      octaveFolded = folded.folded;
    }
    const tol = this.opts.toleranceCents;
    const inTune = Math.abs(cents) <= (this.wasInTune ? tol * 1.6 : tol);
    this.wasInTune = inTune;
    return {
      frequency,
      note: nearestNote(frequency, a4).note,
      targetString: string,
      cents,
      inTune,
      octaveFolded,
      targetFrequency: string ? string.frequency * multiplier : null,
    };
  }
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
