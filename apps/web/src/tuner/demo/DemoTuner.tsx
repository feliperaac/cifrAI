import { useEffect, useMemo, useRef, useState } from 'react';
import {
  INSTRUMENTS,
  TunerTracker,
  type InstrumentId,
  type PitchSourceHandlers,
} from '../../audio/tuner';
import { TunerScreen } from '../TunerScreen';
import type { TunerEngine } from '../useTuner';

/**
 * SÓ DESENVOLVIMENTO (carregado por `import.meta.env.DEV` em TunerPage; fora do bundle de produção).
 * Troca o microfone por leituras forçadas: escolha a corda e o desvio em cents e veja as tarraxas.
 */
export default function DemoTuner() {
  const handlers = useRef<PitchSourceHandlers | null>(null);
  const timer = useRef<number | null>(null);
  const [cents, setCents] = useState(-20);
  const [stringNumber, setStringNumber] = useState(6);
  const params = useRef({ cents: -20, stringNumber: 6, instrument: 'guitar' as InstrumentId });
  useEffect(() => {
    params.current.cents = cents;
    params.current.stringNumber = stringNumber;
  }, [cents, stringNumber]);

  const engine = useMemo<TunerEngine>(
    () => ({
      createSource: (config) => {
        params.current.instrument = config?.instrument ?? 'guitar';
        const twelfth = config?.fret === 'twelfth' ? 2 : 1;
        return {
          start: (h: PitchSourceHandlers) => {
            handlers.current = h;
            timer.current = window.setInterval(() => {
              const list = INSTRUMENTS[params.current.instrument].strings;
              const s = list.find((x) => x.number === params.current.stringNumber) ?? list[0];
              if (!s) return;
              h.onReading(
                {
                  frequency: s.frequency * twelfth * 2 ** (params.current.cents / 1200),
                  clarity: 0.99,
                },
                1,
              );
            }, 60);
            return Promise.resolve();
          },
          stop: () => {
            if (timer.current !== null) window.clearInterval(timer.current);
            return Promise.resolve();
          },
        } as unknown as ReturnType<TunerEngine['createSource']>;
      },
      createTracker: (target, config) => new TunerTracker({ target, ...(config ?? {}) }),
      isMicError: () => null,
    }),
    [],
  );

  return (
    <>
      <div className="card" data-variant="raised">
        <p className="m-0 font-bold">DEMO (só dev): leituras forçadas, sem microfone</p>
        <label className="flex flex-col gap-1">
          Desvio: {cents} cents
          <input
            type="range"
            min={-50}
            max={50}
            value={cents}
            onChange={(e) => setCents(Number(e.target.value))}
          />
        </label>
        <label className="flex flex-col gap-1">
          Corda: {stringNumber}
          <input
            type="range"
            min={1}
            max={6}
            value={stringNumber}
            onChange={(e) => setStringNumber(Number(e.target.value))}
          />
        </label>
        <p className="m-0 text-sm text-muted">
          Ligue o microfone na tela abaixo (não pede permissão). Auto escolhe a corda mais próxima.
        </p>
      </div>
      <TunerScreen tunerOptions={{ loadEngine: () => Promise.resolve(engine) }} />
    </>
  );
}
