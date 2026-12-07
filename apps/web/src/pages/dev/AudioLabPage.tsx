import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChordFrets } from '../../audio/chordNotes';
import type { AudioEngine } from '../../audio/engine';
import {
  harmonicLines,
  levelStats,
  metalMetrics,
  phoneSpeaker,
  type HarmonicLine,
  type MetalMetrics,
} from '../../audio/lowEndAnalysis';
import {
  LOW_END_LEVEL_MATCH,
  lowEndLabelWithRound,
  renderLowEnd,
  ROUND1_IDS,
  ROUND2_IDS,
  type LowEndInstrument,
  type LowEndVariantId,
} from '../../audio/lowEndVariants';
import { BASS_STRINGS, STANDARD_STRINGS, type GuitarString } from '../../audio/tuner/tuning';
import { createWebAudioEngine } from '../../audio/webAudioEngine';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';

// Página só de desenvolvimento (rota registrada apenas com import.meta.env.DEV): textos fora do catálogo i18n de propósito.
// Serve para o USUÁRIO ouvir no celular as variantes de timbre do grave (F3-08) e escolher.
// Baixo e violão têm cada um a sua variante B (a escolha de um não muda o outro).

type Candidate = Exclude<LowEndVariantId, 'current'>;

const BASS_CANDIDATES: readonly Candidate[] = [...ROUND2_IDS, ...ROUND1_IDS];
const GUITAR_CANDIDATES: readonly Candidate[] = ROUND1_IDS;
const DESCRIPTIONS: Record<Candidate, string> = {
  bassRound:
    'Dedo macio, fundamental forte, agudos morrem rápido. É a mais escura: aposta contra o metálico.',
  bassWarm: 'Como a Redonda, com mais médios (150 a 500 Hz): mais corpo e presença no fone.',
  bassPhone:
    'Como a Quente, com a faixa de 200 a 400 Hz mais forte para o alto-falante do celular; a fundamental continua a maior.',
  natural: 'Corpo de caixa, decaimento por nota, dedo e estalo; mantém a fundamental.',
  presence: 'Natural + harmônicos 2 a 4 puros (sem distorção) para mais presença.',
  phone: 'Fundamental reduzida e harmônicos que o alto-falante do celular reproduz.',
};
const SPEAKER_HZ = 180;
const A_THEN_B_GAP_S = 2.4;
const MAX_SPEAKER_TRIM_DB = 10;

type Which = 'A' | 'B' | 'AB' | 'BA';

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
  metal: MetalMetrics;
}

function renderFor(variant: LowEndVariantId, button: StringButton, sampleRate: number) {
  return renderLowEnd(variant, {
    frequency: button.string.frequency,
    sampleRate,
    instrument: button.instrument,
    stringIndex: button.instrument === 'guitar' ? button.string.index : 0,
  });
}

/** RMS (dBFS) já com o nivelamento de volume do motor (LOW_END_LEVEL_MATCH), cheio e pelo alto-falante. */
function matchedLevels(
  variant: LowEndVariantId,
  button: StringButton,
  sampleRate: number,
): { fullDb: number; speakerDb: number } {
  const x = renderFor(variant, button, sampleRate);
  const gain = 20 * Math.log10(LOW_END_LEVEL_MATCH[variant][button.instrument]);
  return {
    fullDb: levelStats(x, sampleRate).rmsDb + gain,
    speakerDb: levelStats(phoneSpeaker(x, sampleRate, SPEAKER_HZ), sampleRate).rmsDb + gain,
  };
}

function measure(
  button: StringButton,
  candidates: readonly Candidate[],
  sampleRate: number,
): Metrics[] {
  const ids: LowEndVariantId[] = ['current', ...candidates];
  return ids.map((variant) => {
    const x = renderFor(variant, button, sampleRate);
    const level = levelStats(x, sampleRate);
    return {
      variant,
      peakDb: level.peakDb,
      rmsDb: level.rmsDb,
      speakerDb: levelStats(phoneSpeaker(x, sampleRate, SPEAKER_HZ), sampleRate).rmsDb,
      harmonics: harmonicLines(x, sampleRate, button.string.frequency, 6),
      metal: metalMetrics(x, sampleRate, button.string.frequency),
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
  /** Entrada do motor B: ganho extra opcional para igualar o volume pelo alto-falante. */
  trimB: GainNode;
}

/** Motores A (som atual) e B (variantes) no mesmo contexto; a saída passa (ou não) por um passa-alta de alto-falante. */
function buildRig(): Rig | null {
  const w = window as unknown as {
    AudioContext?: ContextConstructor;
    webkitAudioContext?: ContextConstructor;
  };
  const Ctor = w.AudioContext ?? w.webkitAudioContext;
  if (Ctor === undefined) return null;
  const context = new Ctor();
  const input = context.createGain();
  const trimB = context.createGain();
  trimB.connect(input);
  const speaker = [0.5412, 1.3066].map((q) => {
    const filter = context.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = SPEAKER_HZ;
    filter.Q.value = q;
    return filter;
  });
  input.connect(context.destination);
  return { context, speaker, input, trimB };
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

/** O motor escreve em `context.destination`; aqui isso vira o nó `target` do rig. */
function contextWithDestination(rig: Rig, target: AudioNode): AudioContext {
  return new Proxy(rig.context, {
    get(proxied, key) {
      if (key === 'destination') return target;
      const value: unknown = Reflect.get(proxied, key, proxied);
      return typeof value === 'function' ? (value as () => unknown).bind(proxied) : value;
    },
  });
}

const fmt = (db: number): string => db.toFixed(1);

interface Engines {
  a: AudioEngine;
  b: Map<LowEndVariantId, AudioEngine>;
  proxyB: AudioContext;
}

const WHICH_LABEL: Record<Which, string> = {
  A: 'A (atual)',
  B: 'B',
  AB: 'A depois B',
  BA: 'B depois A',
};

export default function AudioLabPage() {
  const [bassB, setBassB] = useState<Candidate>('bassRound');
  const [guitarB, setGuitarB] = useState<Candidate>('natural');
  const [simulate, setSimulate] = useState(false);
  const [equalizeSpeaker, setEqualizeSpeaker] = useState(false);
  const [message, setMessage] = useState('Toque num botão para iniciar o áudio.');
  const [metrics, setMetrics] = useState<{
    label: string;
    rows: Metrics[];
    selected: LowEndVariantId;
  } | null>(null);
  const rigRef = useRef<Rig | null>(null);
  const enginesRef = useRef<Engines | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const ensureEngines = useCallback(() => {
    // Chamado sincronamente no gesto: o contexto nasce e é retomado dentro do clique (iOS/Chrome).
    rigRef.current ??= buildRig();
    const rig = rigRef.current;
    if (rig === null) return null;
    void rig.context.resume();
    routeThrough(rig, simulate);
    enginesRef.current ??= {
      a: createWebAudioEngine(contextWithDestination(rig, rig.input)),
      b: new Map(),
      proxyB: contextWithDestination(rig, rig.trimB),
    };
    return { rig, engines: enginesRef.current };
  }, [simulate]);

  const engineB = (engines: Engines, variant: LowEndVariantId): AudioEngine => {
    let engine = engines.b.get(variant);
    if (engine === undefined) {
      engine = createWebAudioEngine(engines.proxyB, { lowEndVariant: variant });
      engines.b.set(variant, engine);
    }
    return engine;
  };

  const disposeEngines = useCallback(() => {
    clearTimeout(timerRef.current);
    const engines = enginesRef.current;
    engines?.a.dispose();
    for (const engine of engines?.b.values() ?? []) engine.dispose();
    enginesRef.current = null;
  }, []);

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

  const play = (button: StringButton, which: Which): void => {
    const ready = ensureEngines();
    if (ready === null) {
      setMessage('Este navegador não tem Web Audio.');
      return;
    }
    clearTimeout(timerRef.current);
    const { engines, rig } = ready;
    const isBass = button.instrument === 'bass';
    const variant: Candidate = isBass ? bassB : guitarB;
    const candidates = isBass ? BASS_CANDIDATES : GUITAR_CANDIDATES;
    const sampleRate = rig.context.sampleRate;

    // Igualar pelo alto-falante: só com a simulação ligada; limitado para não estourar o fone.
    let trimDb = 0;
    if (simulate && equalizeSpeaker) {
      const a = matchedLevels('current', button, sampleRate).speakerDb;
      const b = matchedLevels(variant, button, sampleRate).speakerDb;
      trimDb = Math.min(MAX_SPEAKER_TRIM_DB, Math.max(-MAX_SPEAKER_TRIM_DB, a - b));
    }
    rig.trimB.gain.value = 10 ** (trimDb / 20);

    const runA = (): void => pluck(engines.a, button);
    const runB = (): void => pluck(engineB(engines, variant), button);
    const first = which === 'A' || which === 'AB' ? runA : runB;
    const second = which === 'AB' ? runB : which === 'BA' ? runA : null;
    const bLabel = `B = ${lowEndLabelWithRound(variant)}`;
    const trimText =
      trimDb === 0 ? '' : ` (B com ${trimDb > 0 ? '+' : ''}${fmt(trimDb)} dB pelo alto-falante)`;
    setMessage(
      `${button.string.note} ${isBass ? 'baixo' : 'violão'}: ${WHICH_LABEL[which]}, ${bLabel}${trimText}${rig.context.state === 'running' ? '' : ' (áudio suspenso)'}`,
    );
    first();
    if (second !== null) timerRef.current = setTimeout(second, A_THEN_B_GAP_S * 1000);
    setTimeout(() => {
      setMetrics({
        label: `${button.string.note} (${isBass ? 'baixo' : 'violão'})`,
        rows: measure(button, candidates, sampleRate),
        selected: variant,
      });
    }, 0);
  };

  const stop = (): void => {
    clearTimeout(timerRef.current);
    const engines = enginesRef.current;
    engines?.a.stop();
    for (const engine of engines?.b.values() ?? []) engine.stop();
    setMessage('Parado.');
  };

  const chooser = (
    legend: string,
    name: string,
    candidates: readonly Candidate[],
    value: Candidate,
    onChange: (id: Candidate) => void,
  ) => (
    <fieldset className="flex flex-col gap-2 border-0 p-0">
      <legend className="mb-1 font-semibold">{legend}</legend>
      {candidates.map((id) => (
        <label key={id} className="flex min-h-tap items-start gap-2">
          <input
            type="radio"
            name={name}
            className="mt-1 size-6"
            checked={value === id}
            onChange={() => onChange(id)}
          />
          <span>
            <strong>{lowEndLabelWithRound(id)}</strong>
            <br />
            {DESCRIPTIONS[id]}
          </span>
        </label>
      ))}
    </fieldset>
  );

  const group = (
    title: string,
    buttons: readonly StringButton[],
    selectorLegend: string,
    selectorName: string,
    candidates: readonly Candidate[],
    value: Candidate,
    onChange: (id: Candidate) => void,
  ) => (
    <Card variant="raised" className="flex flex-col gap-3 p-3">
      <h2 className="font-display text-lg font-extrabold">{title}</h2>
      {chooser(selectorLegend, selectorName, candidates, value, onChange)}
      <p className="m-0 text-sm">
        A = som atual do app. B = <strong>{lowEndLabelWithRound(value)}</strong>.
      </p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {buttons.map((button) => (
          <li key={button.id} className="flex flex-wrap items-center gap-2">
            <span className="min-w-28 font-semibold">{button.label}</span>
            <Button variant="secondary" onClick={() => play(button, 'A')}>
              A atual
            </Button>
            <Button onClick={() => play(button, 'B')}>B</Button>
            <Button variant="ghost" onClick={() => play(button, 'AB')}>
              A depois B
            </Button>
            <Button variant="ghost" onClick={() => play(button, 'BA')}>
              B depois A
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
        A é o som atual do app. B é a variante escolhida em cada grupo. O volume de B já vem
        igualado ao de A (mesmo RMS), para comparar timbre e não volume. Use fones e depois só o
        alto-falante do celular. As variantes da rodada 2 existem só para o baixo (o violão ficou
        como estava e só tem as da rodada 1).
      </p>

      <label className="flex min-h-tap items-center gap-2">
        <input
          type="checkbox"
          className="size-6"
          checked={simulate}
          onChange={(event) => setSimulate(event.target.checked)}
        />
        Simular alto-falante de celular (corta abaixo de {SPEAKER_HZ} Hz) no desktop
      </label>
      <label className="flex min-h-tap items-center gap-2">
        <input
          type="checkbox"
          className="size-6"
          checked={equalizeSpeaker}
          disabled={!simulate}
          onChange={(event) => setEqualizeSpeaker(event.target.checked)}
        />
        Com a simulação ligada, igualar B ao A também pelo que sobra no alto-falante (até{' '}
        {MAX_SPEAKER_TRIM_DB} dB; B fica mais alto no fone)
      </label>

      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" onClick={stop}>
          Parar
        </Button>
        <span role="status" aria-live="polite">
          {message}
        </span>
      </div>

      {group(
        'Baixo: E1 A1 D2 G2',
        BASS_BUTTONS,
        'Variante B do baixo',
        'variant-bass',
        BASS_CANDIDATES,
        bassB,
        setBassB,
      )}
      {group(
        'Violão, cordas graves: E2 A2 D3',
        GUITAR_BUTTONS,
        'Variante B do violão',
        'variant-guitar',
        GUITAR_CANDIDATES,
        guitarB,
        setGuitarB,
      )}

      {metrics !== null && (
        <Card variant="raised" className="flex flex-col gap-2 overflow-x-auto p-3">
          <h2 className="font-display text-lg font-extrabold">Medições: {metrics.label}</h2>
          <table className="w-full min-w-[46rem] border-collapse text-left text-sm">
            <caption className="sr-only">
              Pico, RMS, harmônicos e métricas de metalicidade por variante
            </caption>
            <thead>
              <tr>
                <th scope="col">Variante</th>
                <th scope="col">Pico dBFS</th>
                <th scope="col">RMS dBFS</th>
                <th scope="col">RMS no alto-falante</th>
                <th scope="col">H2 / H3 / H4 / H5 / H6 (dB re H1)</th>
                <th scope="col">Centroide Hz</th>
                <th scope="col">&gt; 1,2 kHz (dB re H1)</th>
                <th scope="col">Parciais 7..16 (dB re H1)</th>
                <th scope="col">Queda extra dos agudos (dB)</th>
              </tr>
            </thead>
            <tbody>
              {metrics.rows.map((row) => (
                <tr key={row.variant}>
                  <th scope="row">
                    {row.variant === 'current'
                      ? 'A: '
                      : row.variant === metrics.selected
                        ? 'B: '
                        : ''}
                    {lowEndLabelWithRound(row.variant)}
                  </th>
                  <td>{fmt(row.peakDb)}</td>
                  <td>{fmt(row.rmsDb)}</td>
                  <td>{fmt(row.speakerDb)}</td>
                  <td>
                    {row.harmonics
                      .slice(1, 6)
                      .map((h) => fmt(h.relativeDb))
                      .join(' / ')}
                  </td>
                  <td>{row.metal.centroidHz.toFixed(0)}</td>
                  <td>{fmt(row.metal.highDb)}</td>
                  <td>{fmt(row.metal.upperDb)}</td>
                  <td>{fmt(row.metal.decayExcessDb)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="m-0 text-sm">
            Níveis do buffer normalizado (antes do ganho de igualação). "No alto-falante" = RMS após
            passa-alta de 4ª ordem em {SPEAKER_HZ} Hz (simulação, o aparelho real varia). Metálico =
            centroide alto, muita energia acima de 1,2 kHz e nos parciais 7..16, e queda extra dos
            agudos perto de zero (agudos duram tanto quanto a fundamental).
          </p>
        </Card>
      )}
    </section>
  );
}
