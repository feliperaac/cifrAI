import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  FretMode,
  GuitarString,
  InstrumentId,
  MicErrorCode,
  PitchSource,
  TunerState,
} from '../audio/tuner';
import { isBassInstrument } from '../audio/tuner/tuning';
import { loadInstrument, saveInstrument } from './instruments';
import { clampA4, loadReferencePitch, saveReferencePitch } from '../audio/tuner/referencePitch';
import {
  DEFAULT_BLOCK_MS,
  DIAGNOSTIC_MAX_SAMPLES,
  formatDiagnosticReport,
  platformLabel,
  type DiagnosticSample,
} from './diagnosticsReport';

export type TunerStatus = 'idle' | 'starting' | 'listening' | 'error';
export type TunerTarget = 'auto' | number;
export interface TunerConfig {
  instrument: InstrumentId;
  fret: FretMode;
  /** Referência do lá central (430..450 Hz); ausente = 440. */
  a4Hz?: number;
}

export interface TunerEngine {
  /** A faixa do detector depende do instrumento/casa: a fonte é recriada ao trocar. */
  createSource(config?: TunerConfig): PitchSource;
  /** Único ponto de ligação instrumento/12ª casa -> detector (TunerTracker já suporta ambos). */
  createTracker(
    target: TunerTarget,
    config?: TunerConfig,
  ): {
    setTarget(target: TunerTarget): void;
    configure?(config: Partial<TunerConfig>): void;
    /** Troca o A4 sem zerar o histórico. */
    setReferencePitch?(a4Hz: number): void;
    push(frequency: number | null, rms?: number): TunerState | null;
    /** Dentro do trecho ignorado após uma palhetada. */
    readonly settling?: boolean;
    reset(): void;
  };
  isMicError(error: unknown): MicErrorCode | null;
}

/** Carrega o módulo (e com ele o worklet) só quando a tela do afinador abre. */
let enginePromise: Promise<TunerEngine> | null = null;
export const loadTunerEngine = (): Promise<TunerEngine> => {
  enginePromise ??= import('../audio/tuner').then((mod) => ({
    createSource: (config) =>
      mod.createTunerPitchSource(
        config ? { analyzer: mod.tunerAnalyzerOptions(config.instrument, config.fret) } : {},
      ),
    createTracker: (target, config) => new mod.TunerTracker({ target, ...(config ?? {}) }),
    isMicError: (error) => (error instanceof mod.MicError ? error.code : null),
  }));
  enginePromise.catch(() => {
    enginePromise = null;
  });
  return enginePromise;
};

export interface UseTunerOptions {
  /** Injeção para testes. */
  loadEngine?: () => Promise<TunerEngine>;
  /** Injeção para testes: referência inicial (padrão: a salva no aparelho, ou 440). */
  initialA4Hz?: number;
  /** Injeção para testes: instrumento inicial (padrão: o salvo no aparelho, ou violão). */
  initialInstrument?: InstrumentId;
}

export interface TunerDiagnostics {
  enabled: boolean;
  setEnabled(on: boolean): void;
  /** Última leitura (para a linha ao vivo); null até chegar a primeira com o modo ligado. */
  last: DiagnosticSample | null;
  /** Leituras guardadas (máx. `DIAGNOSTIC_MAX_SAMPLES`, ~25 s). */
  count: number;
  /** Texto colável com as últimas leituras. */
  report(): string;
  clear(): void;
}

export interface UseTuner {
  status: TunerStatus;
  error: MicErrorCode | null;
  /** Nota cromática (ex.: "E2"), ou null em repouso. */
  note: string | null;
  frequency: number | null;
  cents: number | null;
  targetString: GuitarString | null;
  inTune: boolean;
  /** Logo após uma palhetada e ainda sem nota na tela: a UI mostra "ouvindo" em vez de "toque uma corda". */
  settling: boolean;
  target: TunerTarget;
  instrument: InstrumentId;
  /** Baixo: afinar a nota da 12ª casa (uma oitava acima da corda solta). */
  twelfthFret: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  setTarget(target: TunerTarget): void;
  setInstrument(instrument: InstrumentId): void;
  setTwelfthFret(on: boolean): void;
  /** Referência do lá central em Hz (430..450); salva neste aparelho. */
  a4Hz: number;
  setA4Hz(hz: number): void;
  diagnostics: TunerDiagnostics;
}

export function useTuner(options: UseTunerOptions = {}): UseTuner {
  const loadEngine = options.loadEngine ?? loadTunerEngine;
  const [status, setStatus] = useState<TunerStatus>('idle');
  const [error, setError] = useState<MicErrorCode | null>(null);
  const [reading, setReading] = useState<TunerState | null>(null);
  const [settling, setSettling] = useState(false);
  const clearReading = useCallback(() => {
    setReading(null);
    setSettling(false);
  }, []);
  const [target, setTargetState] = useState<TunerTarget>('auto');
  const [a4Hz, setA4State] = useState<number>(() =>
    options.initialA4Hz === undefined ? loadReferencePitch() : clampA4(options.initialA4Hz),
  );
  const [diagEnabled, setDiagEnabledState] = useState(false);
  const [diagLast, setDiagLast] = useState<DiagnosticSample | null>(null);
  const [diagCount, setDiagCount] = useState(0);
  const diagEnabledRef = useRef(false);
  const diagSamples = useRef<DiagnosticSample[]>([]);
  const diagStart = useRef(0);

  const [initialInstrument] = useState<InstrumentId>(
    () => options.initialInstrument ?? loadInstrument(),
  );
  const sourceRef = useRef<PitchSource | null>(null);
  const trackerRef = useRef<ReturnType<TunerEngine['createTracker']> | null>(null);
  const targetRef = useRef<TunerTarget>('auto');
  const [instrument, setInstrumentState] = useState<InstrumentId>(initialInstrument);
  const [twelfthFret, setTwelfthState] = useState(true);
  const twelfthRef = useRef(true);
  const configRef = useRef<TunerConfig>({
    instrument: initialInstrument,
    fret: isBassInstrument(initialInstrument) ? 'twelfth' : 'open',
    a4Hz,
  });
  // Invalida start() em voo quando stop()/desmontagem acontece antes de terminar.
  const runRef = useRef(0);

  // Pré-carrega o código (não o microfone) para o start() ainda cair dentro do gesto.
  useEffect(() => {
    void loadEngine().catch(() => undefined);
  }, [loadEngine]);

  const stop = useCallback(async () => {
    runRef.current += 1;
    const source = sourceRef.current;
    sourceRef.current = null;
    trackerRef.current?.reset();
    trackerRef.current = null;
    clearReading();
    setError(null);
    setStatus('idle');
    await source?.stop();
  }, [clearReading]);

  const start = useCallback(async () => {
    if (sourceRef.current !== null) return;
    const run = ++runRef.current;
    setError(null);
    setStatus('starting');
    let source: PitchSource | null = null;
    try {
      const engine = await loadEngine();
      if (run !== runRef.current) return;
      source = engine.createSource(configRef.current);
      sourceRef.current = source;
      const tracker = engine.createTracker(targetRef.current, configRef.current);
      trackerRef.current = tracker;
      diagStart.current = performance.now();
      await source.start({
        onReading: (r, computeMs, detail) => {
          if (run !== runRef.current) return;
          const state = tracker.push(r === null ? null : r.frequency, detail?.rms);
          setReading(state);
          setSettling(tracker.settling === true);
          if (!diagEnabledRef.current) return;
          const sample: DiagnosticSample = {
            t: (performance.now() - diagStart.current) / 1000,
            rawHz: detail?.candidate?.frequency ?? r?.frequency ?? null,
            acceptedHz: r?.frequency ?? null,
            clarity: detail?.candidate?.clarity ?? r?.clarity ?? null,
            rms: detail?.rms ?? 0,
            computeMs,
            blockMs: detail?.blockMs ?? DEFAULT_BLOCK_MS,
            shown: state
              ? {
                  note: state.note,
                  stringNumber: state.targetString?.number ?? null,
                  cents: state.cents,
                  inTune: state.inTune,
                }
              : null,
          };
          diagSamples.current.push(sample);
          if (diagSamples.current.length > DIAGNOSTIC_MAX_SAMPLES) diagSamples.current.shift();
          setDiagLast(sample);
          setDiagCount(diagSamples.current.length);
        },
        onEnded: () => {
          if (run !== runRef.current) return;
          sourceRef.current = null;
          trackerRef.current = null;
          clearReading();
          setError('failed');
          setStatus('error');
        },
      });
      if (run !== runRef.current) {
        await source.stop();
        return;
      }
      setStatus('listening');
    } catch (cause) {
      if (run !== runRef.current) {
        await source?.stop();
        return;
      }
      const code =
        (await loadEngine()
          .then((e) => e.isMicError(cause))
          .catch(() => null)) ?? 'failed';
      sourceRef.current = null;
      trackerRef.current = null;
      setError(code);
      setStatus('error');
    }
  }, [loadEngine, clearReading]);

  const setTarget = useCallback(
    (next: TunerTarget) => {
      targetRef.current = next;
      setTargetState(next);
      trackerRef.current?.setTarget(next);
      clearReading();
    },
    [clearReading],
  );

  const applyConfig = useCallback(
    (picked: Pick<TunerConfig, 'instrument' | 'fret'>) => {
      const next: TunerConfig = { ...picked, a4Hz: configRef.current.a4Hz ?? 440 };
      configRef.current = next;
      targetRef.current = 'auto';
      setTargetState('auto');
      clearReading();
      // configure() zera o histórico e volta a corda manual para 'auto'.
      trackerRef.current?.configure?.(next);
      // O worklet lê a faixa do detector só na criação: com o microfone ligado, recria a fonte.
      if (sourceRef.current !== null) void stop().then(start);
    },
    [start, stop, clearReading],
  );

  const setInstrument = useCallback(
    (next: InstrumentId) => {
      setInstrumentState(next);
      saveInstrument(next);
      applyConfig({
        instrument: next,
        fret: isBassInstrument(next) && twelfthRef.current ? 'twelfth' : 'open',
      });
    },
    [applyConfig],
  );

  const setTwelfthFret = useCallback(
    (on: boolean) => {
      twelfthRef.current = on;
      setTwelfthState(on);
      applyConfig({
        instrument: configRef.current.instrument,
        fret: isBassInstrument(configRef.current.instrument) && on ? 'twelfth' : 'open',
      });
    },
    [applyConfig],
  );

  const setA4Hz = useCallback((hz: number) => {
    const next = clampA4(hz);
    setA4State(next);
    configRef.current = { ...configRef.current, a4Hz: next };
    saveReferencePitch(next);
    trackerRef.current?.setReferencePitch?.(next);
  }, []);

  const setDiagEnabled = useCallback((on: boolean) => {
    diagEnabledRef.current = on;
    setDiagEnabledState(on);
    if (!on) {
      diagSamples.current = [];
      setDiagLast(null);
      setDiagCount(0);
    }
  }, []);

  const clearDiagnostics = useCallback(() => {
    diagSamples.current = [];
    setDiagLast(null);
    setDiagCount(0);
  }, []);

  const diagnosticsReport = useCallback((): string => {
    const config = configRef.current;
    return formatDiagnosticReport(diagSamples.current, {
      instrument: config.instrument,
      fret: config.fret,
      target: String(targetRef.current),
      a4Hz: config.a4Hz ?? 440,
      platform: platformLabel(globalThis.navigator?.userAgent ?? ''),
      date: new Date().toISOString().slice(0, 10),
    });
  }, []);

  // Libera o microfone ao desmontar (troca de rota) e quando a aba fica oculta.
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') void stop();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      void stop();
    };
  }, [stop]);

  return {
    status,
    error,
    note: reading?.note ?? null,
    frequency: reading?.frequency ?? null,
    cents: reading?.cents ?? null,
    targetString: reading?.targetString ?? null,
    inTune: reading?.inTune ?? false,
    settling: reading === null && settling,
    target,
    instrument,
    twelfthFret,
    start,
    stop,
    setTarget,
    setInstrument,
    setTwelfthFret,
    a4Hz,
    setA4Hz,
    diagnostics: {
      enabled: diagEnabled,
      setEnabled: setDiagEnabled,
      last: diagLast,
      count: diagCount,
      report: diagnosticsReport,
      clear: clearDiagnostics,
    },
  };
}
