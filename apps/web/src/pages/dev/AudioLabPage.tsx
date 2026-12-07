import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChordFrets } from '../../audio/chordNotes';
import type { AudioEngine } from '../../audio/engine';
import {
  harmonicLines,
  levelStats,
  phoneSpeaker,
  type HarmonicLine,
} from '../../audio/lowEndAnalysis';
import {
  LOW_END_VARIANT_LABELS,
  renderLowEnd,
  type LowEndInstrument,
  type LowEndVariantId,
} from '../../audio/lowEndVariants';
import { BASS_STRINGS, STANDARD_STRINGS, type GuitarString } from '../../audio/tuner/tuning';
import { createWebAudioEngine } from '../../audio/webAudioEngine';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';

// Página só de desenvolvimento (rota registrada apenas com import.meta.env.DEV): textos fora do catálogo i18n de propósito.
// Serve para o USUÁRIO ouvir no celular as variantes de timbre do grave (F3-08) e escolher.

const CANDIDATES: readonly Exclude<LowEndVariantId, 'current'>[] = ['natural', 'presence', 'phone'];
const DESCRIPTIONS: Record<Exclude<LowEndVariantId, 'current'>, string> = {
  natural: 'Corpo de caixa, decaimento por nota, dedo e estalo; mantém a fundamental.',
  presence: 'Natural + harmônicos 2 a 4 puros (sem distorção) para mais presença.',
  phone: 'Fundamental reduzida e harmônicos que o alto-falante do celular reproduz.',
};
const SPEAKER_HZ = 180;
const A_THEN_B_GAP_S = 2.4;

interface StringButton {
  id: string;
  label: string;
  instrument: LowEndInstrument;
  string: GuitarString;
}

const BASS_BUTTONS: readonly StringButton[] = BASS_STRINGS.map((string) => ({
  id: `bass-${string.note}`,
  label: `${string.note} (${string.frequency.toFixed(1)} Hz)`,
  instrument: 'bass',
  string,
}));
const GUITAR_BUTTONS: readonly StringButton[] = STANDARD_STRINGS.slice(0, 3).map((string) => ({
  id: `guitar-${string.note}`,
  label: `${string.note} (${string.frequency.toFixed(1)} Hz)`,
  instrument: 'guitar',
  string,
}));

interface Metrics {
  variant: LowEndVariantId;
  peakDb: number;
  rmsDb: number;
  speakerDb: number;
  harmonics: HarmonicLine[];
}

function measure(button: StringButton, sampleRate: number): Metrics[] {
  const ids: LowEndVariantId[] = ['current', ...CANDIDATES];
  return ids.map((variant) => {
    const x = renderLowEnd(variant, {
      frequency: button.string.frequency,
      sampleRate,
      instrument: button.instrument,
      stringIndex: button.instrument === 'guitar' ? button.string.index : 0,
    });
    const level = levelStats(x, sampleRate);
    return {
      variant,
      peakDb: level.peakDb,
      rmsDb: level.rmsDb,
      speakerDb: levelStats(phoneSpeaker(x, sampleRate, SPEAKER_HZ), sampleRate).rmsDb,
      harmonics: harmonicLines(x, sampleRate, button.string.frequency, 6),
    };
  });
}

function openChord(stringIndex: number): ChordFrets {
  return { frets: Array.from({ length: 6 }, (_, i) => (i === stringIndex ? 0 : -1)) };
}

/** Dedilha a corda no motor real (mesmo caminho do app), com a variante do motor. */
function pluck(engine: AudioEngine, button: StringButton): void {
  if (button.instrument === 'bass') {
    engine.playNote(button.string.frequency, { velocity: 0.9, lowEnd: true });
  } else {
    engine.playChord(openChord(button.string.index), { velocity: 0.9 });
  }
}

type ContextConstructor = new () => AudioContext;

interface Rig {
  context: AudioContext;
  speaker: BiquadFilterNode[];
  input: GainNode;
}

/** Motor A (som atual) e B (variante) no mesmo contexto; a saída passa (ou não) por um passa-alta de alto-falante. */
function buildRig(): Rig | null {
  const w = window as unknown as {
    AudioContext?: ContextConstructor;
    webkitAudioContext?: ContextConstructor;
  };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  if (Ctor === undefined) return null;
  const context = new Ctor();
  const input = context.createGain();
  const speaker = [0.5412, 1.3066].map((q) => {
    const filter = context.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = SPEAKER_HZ;
    filter.Q.value = q;
    return filter;
  });
  input.connect(context.destination);
  return { context, speaker, input };
}

function routeThrough(rig: Rig, simulate: boolean): void {
  rig.input.disconnect();
  for (const filter of rig.speaker) filter.disconnect();
  if (simulate) {
    rig.input.connect(rig.speaker[0] as BiquadFilterNode);
    (rig.speaker[0] as BiquadFilterNode).connect(rig.speaker[1] as BiquadFilterNode);
    (rig.speaker[1] as BiquadFilterNode).connect(rig.context.destination);
  } else {
    rig.input.connect(rig.context.destination);
  }
}

/** O motor escreve em `context.destination`; aqui isso vira o nó de entrada do rig. */
function contextWithDestination(rig: Rig): AudioContext {
  return new Proxy(rig.context, {
    get(target, key) {
      if (key === 'destination') return rig.input;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
}

const fmt = (db: number): string => db.toFixed(1);

export default function AudioLabPage() {
  const [candidate, setCandidate] = useState<Exclude<LowEndVariantId, 'current'>>('natural');
  const [simulate, setSimulate] = useState(false);
  const [message, setMessage] = useState('Toque num botão para iniciar o áudio.');
  const [metrics, setMetrics] = useState<{ label: string; rows: Metrics[] } | null>(null);
  const rigRef = useRef<Rig | null>(null);
  const enginesRef = useRef<{ current: AudioEngine; candidate: AudioEngine } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const ensureEngines = useCallback(() => {
    // Chamado sincronamente no gesto: o contexto nasce e é retomado dentro do clique (iOS/Chrome).
    rigRef.current ??= buildRig();
    const rig = rigRef.current;
    if (rig === null) return null;
    void rig.context.resume();
    routeThrough(rig, simulate);
    const current = enginesRef.current;
    if (current === null) {
      const proxy = contextWithDestination(rig);
      enginesRef.current = {
        current: createWebAudioEngine(proxy),
        candidate: createWebAudioEngine(proxy, { lowEndVariant: candidate }),
      };
    }
    return { rig, engines: enginesRef.current as { current: AudioEngine; candidate: AudioEngine } };
  }, [candidate, simulate]);

  const disposeEngines = useCallback(() => {
    clearTimeout(timerRef.current);
    enginesRef.current?.current.dispose();
    enginesRef.current?.candidate.dispose();
    enginesRef.current = null;
  }, []);

  useEffect(() => {
    // Trocar a variante B descarta o motor B (e seus buffers em cache).
    disposeEngines();
  }, [candidate, disposeEngines]);

  useEffect(() => {
    const rig = rigRef.current;
    if (rig !== null) routeThrough(rig, simulate);
  }, [simulate]);

  useEffect(
    () => () => {
      disposeEngines();
      void rigRef.current?.context.close().catch(() => undefined);
      rigRef.current = null;
    },
    [disposeEngines],
  );

  const play = (button: StringButton, which: 'A' | 'B' | 'AB'): void => {
    const ready = ensureEngines();
    if (ready === null) {
      setMessage('Este navegador não tem Web Audio.');
      return;
    }
    clearTimeout(timerRef.current);
    const { engines, rig } = ready;
    const runB = (): void => pluck(engines.candidate, button);
    const label = `${button.string.note} ${which === 'A' ? 'A (atual)' : which === 'B' ? `B (${LOW_END_VARIANT_LABELS[candidate]})` : 'A depois B'}`;
    setMessage(`Tocando ${label}${rig.context.state === 'running' ? '' : ' (áudio suspenso)'}`);
    if (which === 'A' || which === 'AB') pluck(engines.current, button);
    if (which === 'B') runB();
    if (which === 'AB') timerRef.current = setTimeout(runB, A_THEN_B_GAP_S * 1000);
    setTimeout(() => {
      setMetrics({
        label: `${button.string.note} (${button.instrument === 'bass' ? 'baixo' : 'violão'})`,
        rows: measure(button, rig.context.sampleRate),
      });
    }, 0);
  };

  const stop = (): void => {
    clearTimeout(timerRef.current);
    enginesRef.current?.current.stop();
    enginesRef.current?.candidate.stop();
    setMessage('Parado.');
  };

  const group = (title: string, buttons: readonly StringButton[]) => (
    <Card variant="raised" className="flex flex-col gap-2 p-3">
      <h2 className="font-display text-lg font-extrabold">{title}</h2>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {buttons.map((button) => (
          <li key={button.id} className="flex flex-wrap items-center gap-2">
            <span className="min-w-28 font-semibold">{button.label}</span>
            <Button variant="secondary" onClick={() => play(button, 'A')}>
              A atual
            </Button>
            <Button onClick={() => play(button, 'B')}>B</Button>
            <Button variant="ghost" onClick={() => play(button, 'AB')}>
              A, depois B
            </Button>
          </li>
        ))}
      </ul>
    </Card>
  );

  return (
    <section aria-labelledby="audio-lab-title" data-wide="true" className="flex flex-col gap-4">
      <h1 id="audio-lab-title" className="font-display text-2xl font-extrabold">
        Laboratório de áudio do grave (dev, F3-08)
      </h1>
      <p className="m-0">
        A é o som atual do app. B é a variante escolhida abaixo. O volume de B já vem igualado ao de
        A (mesmo RMS), para comparar timbre e não altura de volume. Use fones e depois só o
        alto-falante do celular.
      </p>

      <fieldset className="flex flex-col gap-2 border-0 p-0">
        <legend className="mb-1 font-semibold">Variante B</legend>
        {CANDIDATES.map((id) => (
          <label key={id} className="flex min-h-tap items-start gap-2">
            <input
              type="radio"
              name="variant"
              className="mt-1 size-6"
              checked={candidate === id}
              onChange={() => setCandidate(id)}
            />
            <span>
              <strong>{LOW_END_VARIANT_LABELS[id]}</strong>
              <br />
              {DESCRIPTIONS[id]}
            </span>
          </label>
        ))}
      </fieldset>

      <label className="flex min-h-tap items-center gap-2">
        <input
          type="checkbox"
          className="size-6"
          checked={simulate}
          onChange={(event) => setSimulate(event.target.checked)}
        />
        Simular alto-falante de celular (corta abaixo de {SPEAKER_HZ} Hz) no desktop
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" onClick={stop}>
          Parar
        </Button>
        <span role="status" aria-live="polite">
          {message}
        </span>
      </div>

      {group('Baixo: E1 A1 D2 G2', BASS_BUTTONS)}
      {group('Violão, cordas graves: E2 A2 D3', GUITAR_BUTTONS)}

      {metrics !== null && (
        <Card variant="raised" className="flex flex-col gap-2 overflow-x-auto p-3">
          <h2 className="font-display text-lg font-extrabold">Medições: {metrics.label}</h2>
          <table className="w-full min-w-[34rem] border-collapse text-left text-sm">
            <caption className="sr-only">Pico, RMS e harmônicos relativos por variante</caption>
            <thead>
              <tr>
                <th scope="col">Variante</th>
                <th scope="col">Pico dBFS</th>
                <th scope="col">RMS dBFS</th>
                <th scope="col">RMS no alto-falante</th>
                <th scope="col">H2 / H3 / H4 / H5 / H6 (dB re H1)</th>
              </tr>
            </thead>
            <tbody>
              {metrics.rows.map((row) => (
                <tr key={row.variant}>
                  <th scope="row">{LOW_END_VARIANT_LABELS[row.variant]}</th>
                  <td>{fmt(row.peakDb)}</td>
                  <td>{fmt(row.rmsDb)}</td>
                  <td>{fmt(row.speakerDb)}</td>
                  <td>
                    {row.harmonics
                      .slice(1, 6)
                      .map((h) => fmt(h.relativeDb))
                      .join(' / ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="m-0 text-sm">
            Níveis do buffer normalizado (antes do ganho de igualação). "No alto-falante" = RMS após
            passa-alta de 4ª ordem em {SPEAKER_HZ} Hz (simulação, o aparelho real varia).
          </p>
        </Card>
      )}
    </section>
  );
}
