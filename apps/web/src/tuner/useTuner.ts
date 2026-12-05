import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  FretMode,
  GuitarString,
  InstrumentId,
  MicErrorCode,
  PitchSource,
  TunerState,
} from '../audio/tuner';

export type TunerStatus = 'idle' | 'starting' | 'listening' | 'error';
export type TunerTarget = 'auto' | number;
export interface TunerConfig {
  instrument: InstrumentId;
  fret: FretMode;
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
    push(frequency: number | null): TunerState | null;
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
  target: TunerTarget;
  instrument: InstrumentId;
  /** Baixo: afinar a nota da 12ª casa (uma oitava acima da corda solta). */
  twelfthFret: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  setTarget(target: TunerTarget): void;
  setInstrument(instrument: InstrumentId): void;
  setTwelfthFret(on: boolean): void;
}

export function useTuner(options: UseTunerOptions = {}): UseTuner {
  const loadEngine = options.loadEngine ?? loadTunerEngine;
  const [status, setStatus] = useState<TunerStatus>('idle');
  const [error, setError] = useState<MicErrorCode | null>(null);
  const [reading, setReading] = useState<TunerState | null>(null);
  const [target, setTargetState] = useState<TunerTarget>('auto');

  const sourceRef = useRef<PitchSource | null>(null);
  const trackerRef = useRef<ReturnType<TunerEngine['createTracker']> | null>(null);
  const targetRef = useRef<TunerTarget>('auto');
  const [instrument, setInstrumentState] = useState<InstrumentId>('guitar');
  const [twelfthFret, setTwelfthState] = useState(true);
  const twelfthRef = useRef(true);
  const configRef = useRef<TunerConfig>({ instrument: 'guitar', fret: 'open' });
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
    setReading(null);
    setError(null);
    setStatus('idle');
    await source?.stop();
  }, []);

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
      await source.start({
        onReading: (r) => {
          if (run !== runRef.current) return;
          setReading(tracker.push(r === null ? null : r.frequency));
        },
        onEnded: () => {
          if (run !== runRef.current) return;
          sourceRef.current = null;
          trackerRef.current = null;
          setReading(null);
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
  }, [loadEngine]);

  const setTarget = useCallback((next: TunerTarget) => {
    targetRef.current = next;
    setTargetState(next);
    trackerRef.current?.setTarget(next);
    setReading(null);
  }, []);

  const applyConfig = useCallback(
    (next: TunerConfig) => {
      configRef.current = next;
      targetRef.current = 'auto';
      setTargetState('auto');
      setReading(null);
      // configure() zera o histórico e volta a corda manual para 'auto'.
      trackerRef.current?.configure?.(next);
      // O worklet lê a faixa do detector só na criação: com o microfone ligado, recria a fonte.
      if (sourceRef.current !== null) void stop().then(start);
    },
    [start, stop],
  );

  const setInstrument = useCallback(
    (next: InstrumentId) => {
      setInstrumentState(next);
      applyConfig({
        instrument: next,
        fret: next === 'bass' && twelfthRef.current ? 'twelfth' : 'open',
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
        fret: configRef.current.instrument === 'bass' && on ? 'twelfth' : 'open',
      });
    },
    [applyConfig],
  );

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
    target,
    instrument,
    twelfthFret,
    start,
    stop,
    setTarget,
    setInstrument,
    setTwelfthFret,
  };
}
