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
export function nearestString(frequency: number, maxCents = 300): GuitarString | null {
  let best: GuitarString | null = null;
  let bestDistance = Infinity;
  for (const s of STANDARD_STRINGS) {
    const d = Math.abs(centsBetween(frequency, s.frequency));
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
}

export interface TrackerOptions {
  /** 'auto' ou número da corda (1..6). */
  target?: 'auto' | number;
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
    let string: GuitarString | null;
    let cents: number;
    let octaveFolded = false;
    if (target === 'auto') {
      string = nearestString(frequency);
      cents = string ? centsBetween(frequency, string.frequency) : nearestNote(frequency).cents;
    } else {
      string = STANDARD_STRINGS.find((s) => s.number === target) ?? null;
      const raw = string ? centsBetween(frequency, string.frequency) : nearestNote(frequency).cents;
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
