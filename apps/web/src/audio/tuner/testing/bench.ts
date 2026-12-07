import { analyzerSettingsFor } from '../pitch';
import { LegacyTunerTracker } from './legacyTracker';
import { detectionRange, INSTRUMENTS, STANDARD_STRINGS } from '../tuning';
import type { WindowAnalyzerOptions } from '../windowAnalyzer';
import {
  evaluate,
  runAnalyzer,
  synthesizeMicPluck,
  type EvaluateSpec,
  type RunMetrics,
} from './syntheticPluck';

export interface Scenario {
  name: string;
  highPassHz: number;
  highPassSections?: 1 | 2;
  noiseRms: number;
  level: number;
  amps?: readonly number[];
}

export const SCENARIOS: readonly Scenario[] = [
  { name: 'limpo', highPassHz: 0, noiseRms: 0.003, level: 0.15 },
  { name: 'hp100', highPassHz: 100, noiseRms: 0.004, level: 0.15 },
  { name: 'hp125', highPassHz: 125, noiseRms: 0.004, level: 0.15 },
  { name: 'hp150', highPassHz: 150, noiseRms: 0.004, level: 0.15 },
  { name: 'hp150x2', highPassHz: 150, highPassSections: 2, noiseRms: 0.004, level: 0.15 },
  { name: 'hp125+ruido', highPassHz: 125, noiseRms: 0.012, level: 0.09 },
  {
    name: 'fund-fraca',
    highPassHz: 150,
    highPassSections: 2,
    noiseRms: 0.004,
    level: 0.15,
    amps: [0.05, 1, 0.22, 0.4, 0.25, 0.12],
  },
];

export interface Grid {
  detunes: readonly number[];
  seeds: readonly number[];
  sampleRates: readonly number[];
}

/** Grade completa (relatório, ~40 s por pipeline) e rápida (teste de regressão, ~6 s). */
export const FULL_GRID: Grid = {
  detunes: [-40, -15, 0, 15, 40],
  seeds: [1, 2],
  sampleRates: [44100, 48000],
};
export const QUICK_GRID: Grid = { detunes: [-30, 0, 25], seeds: [1], sampleRates: [48000] };

export interface PipelineConfig {
  /** Opções do analisador por taxa de amostragem. */
  analyzer: (sampleRate: number) => WindowAnalyzerOptions;
  makeTracker?: EvaluateSpec['makeTracker'];
}

/** Configuração em produção ANTES da F3-07 (janela 4096, hop 2048, faixa 70..1000). */
export const baselinePipeline: PipelineConfig = {
  analyzer: (sr) => {
    const { frameSize, pitch } = analyzerSettingsFor(sr, detectionRange(INSTRUMENTS.guitar));
    return { frameSize, hop: 2048, pitch: { ...pitch, verifyHarmonics: false, refine: false } };
  },
  makeTracker: () => new LegacyTunerTracker({ target: 'auto' }),
};

/** Configuração atual (o que `tunerAnalyzerOptions` e `new TunerTracker` entregam em produção). */
export const makeCurrentPipeline = (
  pitchOverrides: Partial<WindowAnalyzerOptions['pitch'] & object> = {},
  tracker?: PipelineConfig['makeTracker'],
): PipelineConfig => ({
  analyzer: (sr) => {
    const { frameSize, pitch } = analyzerSettingsFor(sr, detectionRange(INSTRUMENTS.guitar));
    return { frameSize, hop: 2048, pitch: { ...pitch, ...pitchOverrides } };
  },
  ...(tracker ? { makeTracker: tracker } : {}),
});

export const currentPipeline: PipelineConfig = makeCurrentPipeline();

export interface Aggregate {
  runs: number;
  octaveErrorRate: number;
  otherErrorRate: number;
  nullRate: number;
  jitterCents: number;
  sustainJitterCents: number;
  wrongStringRate: number;
  blanksPerRun: number;
  flipsPerRun: number;
  shownJitterCents: number;
  shownMaxAbsCents: number;
  noShowRuns: number;
  timeToShow: number;
}

const mean = (v: number[]): number =>
  v.length === 0 ? 0 : v.reduce((a, b) => a + b, 0) / v.length;

export function aggregate(runs: RunMetrics[]): Aggregate {
  const shown = runs.map((r) => r.tracker);
  const times = shown.map((s) => s.timeToShow).filter((x): x is number => x !== null);
  return {
    runs: runs.length,
    octaveErrorRate: mean(runs.map((r) => r.octaveErrorRate)),
    otherErrorRate: mean(runs.map((r) => r.otherErrorRate)),
    nullRate: mean(runs.map((r) => r.nullRate)),
    jitterCents: mean(runs.map((r) => r.jitterCents)),
    sustainJitterCents: mean(runs.map((r) => r.sustainJitterCents)),
    wrongStringRate: mean(shown.map((s) => s.wrongStringRate)),
    blanksPerRun: mean(shown.map((s) => s.blanks)),
    flipsPerRun: mean(shown.map((s) => s.stringFlips)),
    shownJitterCents: mean(shown.map((s) => s.shownJitterCents)),
    shownMaxAbsCents: Math.max(0, ...shown.map((s) => s.shownMaxAbsCents)),
    noShowRuns: shown.filter((s) => s.timeToShow === null).length,
    timeToShow: mean(times),
  };
}

export function runCell(
  stringIndex: number,
  scenario: Scenario,
  pipeline: PipelineConfig,
  grid: Grid = FULL_GRID,
): Aggregate {
  const s = STANDARD_STRINGS[stringIndex];
  if (!s) throw new Error('corda');
  const runs: RunMetrics[] = [];
  for (const sr of grid.sampleRates) {
    for (const detune of grid.detunes) {
      for (const seed of grid.seeds) {
        const trueHz = s.frequency * 2 ** (detune / 1200);
        const pluck = synthesizeMicPluck({
          f0: trueHz,
          sampleRate: sr,
          level: scenario.level,
          highPassHz: scenario.highPassHz,
          ...(scenario.highPassSections ? { highPassSections: scenario.highPassSections } : {}),
          noiseRms: scenario.noiseRms,
          ...(scenario.amps ? { amps: scenario.amps } : {}),
          seed: seed * 101 + stringIndex,
        });
        const readings = runAnalyzer(pluck, sr, pipeline.analyzer(sr));
        runs.push(
          evaluate(readings, {
            trueHz,
            stringNumber: s.number,
            ...(pipeline.makeTracker ? { makeTracker: pipeline.makeTracker } : {}),
          }),
        );
      }
    }
  }
  return aggregate(runs);
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

export function benchTable(
  pipeline: PipelineConfig,
  strings: readonly number[] = [0, 5],
  scenarios: readonly Scenario[] = SCENARIOS,
  grid: Grid = FULL_GRID,
): { text: string; cells: Map<string, Aggregate> } {
  const cells = new Map<string, Aggregate>();
  const lines = [
    'corda  cenario       oitava  outro  nulo   jitter  sustain | exib.errada  apaga  troca  jitterExib  maxExib  semExib  tExib',
  ];
  for (const si of strings) {
    for (const sc of scenarios) {
      const a = runCell(si, sc, pipeline, grid);
      cells.set(`${si}:${sc.name}`, a);
      lines.push(
        [
          STANDARD_STRINGS[si]?.note.padEnd(6),
          sc.name.padEnd(13),
          pct(a.octaveErrorRate).padStart(6),
          pct(a.otherErrorRate).padStart(6),
          pct(a.nullRate).padStart(6),
          `${a.jitterCents.toFixed(2)}c`.padStart(7),
          `${a.sustainJitterCents.toFixed(2)}c`.padStart(7),
          '|',
          pct(a.wrongStringRate).padStart(10),
          a.blanksPerRun.toFixed(2).padStart(6),
          a.flipsPerRun.toFixed(2).padStart(6),
          `${a.shownJitterCents.toFixed(2)}c`.padStart(10),
          `${a.shownMaxAbsCents.toFixed(0)}c`.padStart(8),
          `${a.noShowRuns}/${a.runs}`.padStart(8),
          `${a.timeToShow.toFixed(2)}s`.padStart(6),
        ].join('  '),
      );
    }
  }
  return { text: lines.join('\n'), cells };
}
