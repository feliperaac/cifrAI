import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { STANDARD_STRINGS, TunerTracker } from './tuning';
import {
  runAnalyzer,
  synthesizeMicPluck,
  type PluckSpec,
  type RawReading,
} from './testing/syntheticPluck';
import {
  baselinePipeline,
  benchTable,
  currentPipeline,
  QUICK_GRID,
  runCell,
  SCENARIOS,
  type Aggregate,
} from './testing/bench';

/**
 * Regressão da F3-07: sinais sintéticos "realistas" (série harmônica com decaimento, ataque
 * inarmônico, passa-altas de microfone de celular, ruído) em E2 (6ª) e E4 (1ª).
 * A tabela completa (antes/depois) sai com TUNER_BENCH=before|after (ver validation_log.md).
 */
const E2 = 0;
const E4 = 5;
const byName = (name: string) => {
  const sc = SCENARIOS.find((s) => s.name === name);
  if (!sc) throw new Error(name);
  return sc;
};
const cells = (pipeline: typeof currentPipeline, stringIndex: number): Map<string, Aggregate> =>
  new Map(
    SCENARIOS.filter((s) => s.name !== 'hp125+ruido').map((s) => [
      s.name,
      runCell(stringIndex, s, pipeline, QUICK_GRID),
    ]),
  );

describe('precisão do afinador em E2 e E4 (pipeline atual)', () => {
  for (const [label, index] of [
    ['E2 (6ª)', E2],
    ['E4 (1ª)', E4],
  ] as const) {
    it(`${label}: sem erro de oitava, sem corda errada, jitter baixo`, () => {
      for (const [name, a] of cells(currentPipeline, index)) {
        expect(a.octaveErrorRate, `${label} ${name} oitava`).toBeLessThan(0.02);
        expect(a.otherErrorRate, `${label} ${name} outro`).toBeLessThan(0.02);
        expect(a.wrongStringRate, `${label} ${name} corda errada`).toBe(0);
        expect(a.blanksPerRun, `${label} ${name} apaga`).toBeLessThan(0.25);
        expect(a.flipsPerRun, `${label} ${name} troca`).toBe(0);
        expect(a.shownJitterCents, `${label} ${name} jitter exibido`).toBeLessThan(1.5);
        expect(a.shownMaxAbsCents, `${label} ${name} erro máx. exibido`).toBeLessThan(5);
        expect(a.noShowRuns, `${label} ${name} sem exibir`).toBe(0);
      }
    }, 120_000);
  }

  it('E4: jitter leitura a leitura < 0,5 cent com o refinamento em lags longos', () => {
    for (const [name, a] of cells(currentPipeline, E4)) {
      expect(a.jitterCents, name).toBeLessThan(0.5);
    }
  }, 120_000);

  it('antes da correção: E4 com fundamental fraca errava de oitava e mostrava corda errada', () => {
    const before = runCell(E4, byName('fund-fraca'), baselinePipeline, QUICK_GRID);
    const after = runCell(E4, byName('fund-fraca'), currentPipeline, QUICK_GRID);
    expect(before.octaveErrorRate).toBeGreaterThan(0.1);
    expect(before.wrongStringRate).toBeGreaterThan(0.05);
    expect(after.octaveErrorRate).toBeLessThan(0.02);
    expect(after.wrongStringRate).toBe(0);
  }, 120_000);
});

/**
 * Ataque da palhetada (capturas reais, Android 10 / Chrome): a leitura sai 7 a 9 cents acima e cai
 * para 2 a 4 em ~0,5 s (tensão da corda); na E4 o 1º quadro do ataque pode vir como f0/3 com
 * clareza ~0,9 (aceito pelo YIN) e o glide continua por ~3 s. O que a agulha exibe não pode pular.
 */
describe('ataque da palhetada', () => {
  const SR = 48000;
  const e2 = STANDARD_STRINGS[E2]?.frequency ?? 0;
  const e4 = STANDARD_STRINGS[E4]?.frequency ?? 0;
  const SEEDS = [1, 2, 3, 7, 11];
  /** Medido na E2 (hp125): +9 no ataque e ~+3 em 0,5 s, como nas capturas do celular. */
  const e2Glide: PluckSpec = {
    f0: e2,
    sampleRate: SR,
    level: 0.15,
    highPassHz: 125,
    noiseRms: 0.004,
    glide: { fromCents: 6, toCents: -0.5, tauSec: 0.25 },
  };
  /** E4: +4 -> -1,5 cents em ~3 s (glide sustentado). */
  const e4Glide: PluckSpec = {
    f0: e4,
    sampleRate: SR,
    level: 0.15,
    highPassHz: 125,
    noiseRms: 0.004,
    ringSec: 3.6,
    decayScale: 4,
    glide: { fromCents: 4.2, toCents: -1.6, tauSec: 1.0 },
  };

  interface Frame {
    t: number;
    cents: number;
    inTune: boolean;
    string: number | null;
    hz: number;
  }
  interface Run {
    shown: Frame[];
    /** Quadros em branco depois da primeira exibição (a tela apagou). */
    blanks: number;
    timeToShow: number;
  }
  type Mutate = (readings: RawReading[]) => void;
  const play = (spec: PluckSpec, withRms: boolean, mutate?: Mutate): Run => {
    const endSec = spec.f0 === e4 ? 3.3 : 0.9;
    const readings = runAnalyzer(synthesizeMicPluck(spec), SR, {
      ...currentPipeline.analyzer(SR),
    });
    mutate?.(readings);
    const tracker = new TunerTracker({ target: 'auto' });
    const shown: Frame[] = [];
    let blanks = 0;
    for (const r of readings) {
      const st = tracker.push(r.frequency, withRms ? r.rms : undefined);
      if (r.t <= 0 || r.t > endSec) continue;
      if (st)
        shown.push({
          t: r.t,
          cents: st.cents,
          inTune: st.inTune,
          string: st.targetString?.number ?? null,
          hz: st.frequency,
        });
      else if (shown.length > 0) blanks += 1;
    }
    return { shown, blanks, timeToShow: shown[0]?.t ?? Infinity };
  };
  const maxAbs = (run: Run) => Math.max(...run.shown.map((f) => Math.abs(f.cents)));
  const inTuneFlips = (run: Run) =>
    run.shown.filter((f, i) => i > 0 && f.inTune !== run.shown[i - 1]?.inTune).length;
  const worst = (runs: Run[]) => Math.max(...runs.map((r) => r.timeToShow));

  /** Troca as 2 primeiras leituras com som por f0/3 (clareza 0,9) e 615 Hz, como no celular. */
  const injectSubharmonic =
    (f0: number): Mutate =>
    (readings) => {
      const firstTone = readings.findIndex((r) => r.t > 0 && r.frequency !== null);
      const first = readings[firstTone];
      const second = readings[firstTone + 1];
      if (first) {
        first.frequency = f0 / 3;
        first.clarity = 0.9;
      }
      if (second) {
        second.frequency = f0 / 3;
        second.clarity = 0.87;
      }
    };

  it('E2: sem tratamento a agulha mostra >5 cents e depois vira "afinada"', () => {
    const run = play({ ...e2Glide, seed: 1 }, false);
    expect(run.shown[0]?.cents).toBeGreaterThan(5);
    expect(inTuneFlips(run)).toBeGreaterThan(0);
  });

  it('E2: com tratamento nunca passa de 5 cents depois de exibir e não troca de estado', () => {
    for (const seed of SEEDS) {
      const run = play({ ...e2Glide, seed }, true);
      expect(run.shown.length, `seed ${seed}`).toBeGreaterThan(10);
      expect(maxAbs(run), `seed ${seed}`).toBeLessThanOrEqual(5);
      expect(inTuneFlips(run), `seed ${seed}`).toBe(0);
      expect(run.blanks, `seed ${seed}`).toBe(0);
    }
  });

  it('tempo até a primeira leitura exibida segue razoável', () => {
    const withGate = SEEDS.map((seed) => play({ ...e2Glide, seed }, true));
    const without = SEEDS.map((seed) => play({ ...e2Glide, seed }, false));
    const e4Gate = SEEDS.map((seed) => play({ ...e4Glide, seed }, true));
    const e4Plain = SEEDS.map((seed) => play({ ...e4Glide, seed }, false));
    console.info(
      `1ª leitura exibida (pior de ${SEEDS.length} sementes): E2 ${worst(without).toFixed(3)} s -> ${worst(withGate).toFixed(3)} s; E4 ${worst(e4Plain).toFixed(3)} s -> ${worst(e4Gate).toFixed(3)} s (sem -> com tratamento)`,
    );
    expect(worst(withGate)).toBeLessThan(0.45);
    expect(worst(e4Gate)).toBeLessThan(0.45);
  }, 30_000);

  it('E4: glide longo (+4 -> -1,5 cents em 3 s) sem a tela piscar nem trocar de estado', () => {
    for (const seed of SEEDS) {
      const run = play({ ...e4Glide, seed }, true);
      expect(run.shown.length, `seed ${seed}`).toBeGreaterThan(50);
      expect(run.blanks, `seed ${seed}`).toBe(0);
      expect(maxAbs(run), `seed ${seed}`).toBeLessThanOrEqual(5);
      expect(inTuneFlips(run), `seed ${seed}`).toBe(0);
      expect(
        run.shown.every((f) => f.string === 1),
        `seed ${seed}`,
      ).toBe(true);
      expect(run.shown.at(-1)?.cents ?? 9, `seed ${seed}`).toBeLessThan(0);
    }
  });

  it('E4: 1º quadro do ataque em f0/3 (clareza ~0,9) nunca vira leitura exibida nem apaga a tela', () => {
    for (const seed of SEEDS) {
      const run = play({ ...e4Glide, seed }, true, injectSubharmonic(e4));
      expect(run.shown.length, `seed ${seed}`).toBeGreaterThan(50);
      expect(
        run.shown.every((f) => f.string === 1 && Math.abs(f.hz / e4 - 1) < 0.02),
        `seed ${seed}: corda 5 / 110 Hz apareceu`,
      ).toBe(true);
      expect(run.blanks, `seed ${seed}`).toBe(0);
      expect(maxAbs(run), `seed ${seed}`).toBeLessThanOrEqual(5);
    }
  });

  it('controle: sem o tratamento, dois quadros em f0/3 mostram a 5ª corda (A2)', () => {
    const wrong = SEEDS.map((seed) =>
      play({ ...e4Glide, seed }, false, injectSubharmonic(e4)).shown.some((f) => f.string === 5),
    );
    expect(wrong.some(Boolean)).toBe(true);
  });
});

const which = process.env['TUNER_BENCH'];
describe.skipIf(!which)('tabela completa (TUNER_BENCH=before|after)', () => {
  it('grava a tabela no arquivo indicado em TUNER_BENCH_OUT', () => {
    const { text } = benchTable(which === 'before' ? baselinePipeline : currentPipeline, [E2, E4]);
    const out = process.env['TUNER_BENCH_OUT'];
    if (out) writeFileSync(out, text);
    else console.log(text);
  }, 600_000);
});
