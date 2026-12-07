/** Cópia congelada do TunerTracker de antes da F3-07 (comparação antes/depois). Só para testes. */
import {
  centsBetween,
  DEFAULT_TOLERANCE_CENTS,
  fretMultiplier,
  foldOctave,
  INSTRUMENTS,
  nearestNote,
  nearestString,
  type FretMode,
  type GuitarString,
  type InstrumentId,
  type TunerState,
} from '../tuning';

interface TrackerOptions {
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
export class LegacyTunerTracker {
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
