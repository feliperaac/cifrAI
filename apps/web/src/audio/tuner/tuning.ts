/** Utilitários puros do afinador: nota, cents, corda alvo, estabilização. */

export const A4_HZ = 440;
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

export type InstrumentId = 'guitar' | 'bass';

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
 */
export const INSTRUMENTS: Readonly<Record<InstrumentId, Instrument>> = {
  guitar: { id: 'guitar', strings: STANDARD_STRINGS, minFrequency: 70, maxFrequency: 1000 },
  bass: {
    id: 'bass',
    strings: buildStrings([28, 33, 38, 43]),
    minFrequency: 33,
    maxFrequency: 600,
  },
};

export const BASS_STRINGS: readonly GuitarString[] = INSTRUMENTS.bass.strings;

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
  /** 'auto' ou número da corda (1..6 violão; 1..4 baixo). */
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
}

/**
 * Estabiliza leituras ruidosas: mediana em log-frequência, rejeição de outliers,
 * histerese no estado "afinado" (entra em ±tol, sai em ±1,6·tol) e segura a última nota por
 * `releaseAfter` leituras nulas, para o ponteiro não piscar entre batidas da corda.
 */
export class TunerTracker {
  private readonly opts: Required<TrackerOptions>;
  private history: number[] = [];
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
      ...options,
    };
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
    this.misses = 0;
    this.wasInTune = false;
    this.last = null;
  }

  /** `frequency` = leitura do detector, ou `null` para silêncio/ruído. */
  push(frequency: number | null): TunerState | null {
    if (frequency === null) {
      this.misses += 1;
      if (this.misses >= this.opts.releaseAfter) this.reset();
      return this.last;
    }
    this.misses = 0;
    const logHz = Math.log2(frequency);
    if (this.history.length >= this.opts.minReadings) {
      const med = median(this.history);
      if (Math.abs(1200 * (logHz - med)) > this.opts.outlierCents) {
        // Nota nova (troca de corda): só aceita depois de 2 leituras coerentes entre si.
        const prev = this.history[this.history.length - 1] ?? med;
        if (Math.abs(1200 * (logHz - prev)) > this.opts.outlierCents) {
          this.history = [logHz];
          this.last = null;
          return null;
        }
        return this.last;
      }
    }
    this.history.push(logHz);
    if (this.history.length > this.opts.window) this.history.shift();
    if (this.history.length < this.opts.minReadings) return this.last;

    const smoothed = 2 ** median(this.history);
    this.last = this.evaluate(smoothed);
    return this.last;
  }

  private evaluate(frequency: number): TunerState {
    const { target } = this.opts;
    const strings = INSTRUMENTS[this.opts.instrument].strings;
    const multiplier = fretMultiplier(this.opts.fret);
    let string: GuitarString | null;
    let cents: number;
    let octaveFolded = false;
    if (target === 'auto') {
      string = nearestString(frequency, 300, strings, multiplier);
      cents = string
        ? centsBetween(frequency, string.frequency * multiplier)
        : nearestNote(frequency).cents;
    } else {
      string = strings.find((s) => s.number === target) ?? null;
      const raw = string
        ? centsBetween(frequency, string.frequency * multiplier)
        : nearestNote(frequency).cents;
      const folded = foldOctave(raw);
      cents = folded.cents;
      octaveFolded = folded.folded;
    }
    const tol = this.opts.toleranceCents;
    const inTune = Math.abs(cents) <= (this.wasInTune ? tol * 1.6 : tol);
    this.wasInTune = inTune;
    return {
      frequency,
      note: nearestNote(frequency).note,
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
