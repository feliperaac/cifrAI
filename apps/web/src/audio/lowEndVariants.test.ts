import { describe, expect, it } from 'vitest';
import {
  bandLevelDb,
  envelopeStats,
  harmonicLines,
  levelStats,
  measureFundamental,
  measureHarmonicPitch,
  phoneSpeaker,
} from './lowEndAnalysis';
import {
  LOW_END_LEVEL_MATCH,
  LOW_END_VARIANT_IDS,
  renderLowEnd,
  usesLowEndVariant,
  type LowEndInstrument,
  type LowEndVariantId,
} from './lowEndVariants';

interface Note {
  name: string;
  hz: number;
  instrument: LowEndInstrument;
  stringIndex: number;
}

// Baixo: E1 A1 D2 G2. Violão (afinação de chordNotes): E2 A2 D3.
const NOTES: readonly Note[] = [
  { name: 'E1', hz: 41.2, instrument: 'bass', stringIndex: 0 },
  { name: 'A1', hz: 55.0, instrument: 'bass', stringIndex: 0 },
  { name: 'D2', hz: 73.42, instrument: 'bass', stringIndex: 0 },
  { name: 'G2', hz: 98.0, instrument: 'bass', stringIndex: 0 },
  { name: 'E2', hz: 82.41, instrument: 'guitar', stringIndex: 0 },
  { name: 'A2', hz: 110.0, instrument: 'guitar', stringIndex: 1 },
  { name: 'D3', hz: 146.83, instrument: 'guitar', stringIndex: 2 },
];
const NEW_VARIANTS = LOW_END_VARIANT_IDS.filter((v) => v !== 'current');
const cache = new Map<string, Float32Array>();

function render(variant: LowEndVariantId, note: Note, sampleRate = 44100): Float32Array {
  const key = `${variant}:${note.name}:${sampleRate}`;
  let samples = cache.get(key);
  if (samples === undefined) {
    samples = renderLowEnd(variant, {
      frequency: note.hz,
      sampleRate,
      instrument: note.instrument,
      stringIndex: note.stringIndex,
    });
    cache.set(key, samples);
  }
  return samples;
}

const cents = (f: number, target: number) => 1200 * Math.log2(f / target);

describe('variantes do grave (F3-08)', () => {
  it.each([44100, 48000])('afinação: erro < 2 cents em todas as notas (%i Hz)', (sampleRate) => {
    const report: string[] = [];
    for (const variant of NEW_VARIANTS) {
      for (const note of NOTES) {
        const x = render(variant, note, sampleRate);
        // Fundamental presente: pico espectral. Celular (fundamental atenuada): harmônicos sintetizados.
        const first = Math.max(2, Math.ceil(200 / note.hz));
        const f =
          variant === 'phone'
            ? measureHarmonicPitch(x, sampleRate, note.hz, [first, first + 1, first + 2])
            : measureFundamental(x, sampleRate, note.hz);
        const err = cents(f, note.hz);
        report.push(`${variant} ${note.name} ${err.toFixed(2)}`);
        expect(Math.abs(err), `${variant} ${note.name}`).toBeLessThan(2);
      }
    }
    if (process.env['SHOW_CENTS']) console.log(report.join('\n'));
  });

  it('sem clipping, normalizado, ataque imediato, fim em silêncio e cauda em queda', () => {
    for (const variant of NEW_VARIANTS) {
      for (const note of NOTES) {
        const x = render(variant, note);
        let peak = 0;
        let finite = true;
        for (const v of x) {
          finite &&= Number.isFinite(v);
          peak = Math.max(peak, Math.abs(v));
        }
        const id = `${variant} ${note.name}`;
        expect(finite, id).toBe(true);
        expect(peak, id).toBeLessThanOrEqual(0.851);
        expect(peak, id).toBeGreaterThan(0.84);
        expect(x[x.length - 1], id).toBeCloseTo(0, 3);
        expect(x[0], id).toBeCloseTo(0, 3);
        const early = x.subarray(0, Math.floor(0.03 * 44100));
        expect(Math.max(...early.map(Math.abs)), id).toBeGreaterThan(0.1 * peak);
        const first = levelStats(x.subarray(Math.floor(0.3 * 44100)), 44100, 0.2).rmsDb;
        const late = levelStats(x.subarray(Math.floor(2.4 * 44100)), 44100, 0.2).rmsDb;
        expect(late, id).toBeLessThan(first - 3);
      }
    }
  });

  it('é determinística e rejeita entrada inválida', () => {
    const note = NOTES[0] as Note;
    const again = renderLowEnd('presence', {
      frequency: note.hz,
      sampleRate: 44100,
      instrument: 'bass',
    });
    expect(again).toEqual(render('presence', note));
    expect(() =>
      renderLowEnd('natural', { frequency: 0, sampleRate: 44100, instrument: 'bass' }),
    ).toThrow(RangeError);
  });

  it('timbre sem aspereza: quase nada acima de 3 kHz', () => {
    for (const variant of NEW_VARIANTS) {
      for (const note of NOTES) {
        const x = render(variant, note);
        const ratio = bandLevelDb(x, 44100, 3000, 12000) - bandLevelDb(x, 44100, 20, 12000);
        expect(ratio, `${variant} ${note.name}`).toBeLessThan(-20);
      }
    }
  });

  it('inarmonicidade leve: 8º parcial entre +2 e +8 cents (natural e presença)', () => {
    for (const variant of ['natural', 'presence'] as const) {
      for (const note of NOTES) {
        const line = harmonicLines(render(variant, note), 44100, note.hz, 8)[7];
        const stretch = line?.stretchCents ?? 0;
        expect(stretch, `${variant} ${note.name}`).toBeGreaterThan(2);
        expect(stretch, `${variant} ${note.name}`).toBeLessThan(8);
      }
    }
  });

  it('fundamental forte em natural (H1 é o maior parcial em baixo) e reduzida no celular', () => {
    for (const note of NOTES) {
      const natural = harmonicLines(render('natural', note), 44100, note.hz, 6);
      expect(Math.max(...natural.slice(1).map((l) => l.relativeDb)), note.name).toBeLessThan(4);
      const phone = harmonicLines(render('phone', note), 44100, note.hz, 8);
      expect(Math.max(...phone.slice(1).map((l) => l.relativeDb)), note.name).toBeGreaterThan(6);
    }
  });

  it('celular: mais energia na faixa que o alto-falante reproduz (> 180 Hz) do que `natural`', () => {
    const report: string[] = [];
    for (const note of NOTES) {
      const share = (variant: LowEndVariantId) => {
        const x = render(variant, note);
        return levelStats(phoneSpeaker(x, 44100), 44100).rmsDb - levelStats(x, 44100).rmsDb;
      };
      report.push(
        `${note.name} perda no alto-falante: atual ${share('current').toFixed(1)} natural ${share('natural').toFixed(1)} presença ${share('presence').toFixed(1)} celular ${share('phone').toFixed(1)}`,
      );
      expect(share('phone'), note.name).toBeGreaterThan(share('natural') + 1);
      expect(share('presence'), note.name).toBeGreaterThan(share('natural'));
    }
    if (process.env['SHOW_CENTS']) console.log(report.join('\n'));
  });

  it('calibração de nível (LOW_END_LEVEL_MATCH) dentro de +-2 dB do som atual, por instrumento', () => {
    for (const instrument of ['bass', 'guitar'] as const) {
      const notes = NOTES.filter((n) => n.instrument === instrument);
      const mean = (variant: LowEndVariantId) =>
        notes.reduce((sum, n) => sum + levelStats(render(variant, n), 44100).rmsDb, 0) /
        notes.length;
      const current = mean('current');
      for (const variant of NEW_VARIANTS) {
        const matched = mean(variant) + 20 * Math.log10(LOW_END_LEVEL_MATCH[variant][instrument]);
        expect(Math.abs(matched - current), `${variant} ${instrument}`).toBeLessThan(2);
      }
    }
  });

  it('só as notas graves usam a variante; o padrão continua sendo o som atual', () => {
    expect(usesLowEndVariant('current', 41)).toBe(false);
    expect(usesLowEndVariant('phone', 41)).toBe(true);
    expect(usesLowEndVariant('natural', 146.83)).toBe(true);
    expect(usesLowEndVariant('phone', 196)).toBe(true);
    for (const hz of [246.94, 329.63, 440]) expect(usesLowEndVariant('phone', hz)).toBe(false);
  });

  it('custo de síntese por nota (mínimo de 5 execuções) fica na mesma ordem do som atual', () => {
    const time = (variant: LowEndVariantId, note: Note) => {
      let best = Infinity;
      for (let i = 0; i < 5; i += 1) {
        const t0 = performance.now();
        renderLowEnd(variant, {
          frequency: note.hz,
          sampleRate: 48000,
          instrument: note.instrument,
          stringIndex: note.stringIndex,
        });
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    const report: string[] = [];
    for (const note of [NOTES[0], NOTES[6]] as Note[]) {
      const base = time('current', note);
      for (const variant of NEW_VARIANTS) {
        const ms = time(variant, note);
        report.push(`${note.name} ${variant} ${ms.toFixed(1)} ms (atual ${base.toFixed(1)} ms)`);
        expect(ms, `${variant} ${note.name}`).toBeLessThan(Math.max(base * 8, 80));
      }
    }
    if (process.env['SHOW_CENTS']) console.log(report.join('\n'));
  });

  it('envelope: ataque rápido e t20 entre 0,8 e 4,5 s (sem som de órgão)', () => {
    for (const variant of NEW_VARIANTS) {
      for (const note of NOTES) {
        const env = envelopeStats(render(variant, note), 44100);
        expect(env.attackS, `${variant} ${note.name}`).toBeLessThan(0.5);
        expect(env.t20S ?? 5, `${variant} ${note.name}`).toBeGreaterThan(0.8);
        expect(env.t20S ?? 5, `${variant} ${note.name}`).toBeLessThan(4.5);
      }
    }
  });

  it('velocity: toque suave é mais escuro (menos energia acima de 600 Hz) que o forte', () => {
    const note = NOTES[4] as Note;
    const at = (velocity: number) =>
      renderLowEnd('natural', {
        frequency: note.hz,
        sampleRate: 44100,
        instrument: note.instrument,
        velocity,
      });
    const hi = (x: Float32Array) =>
      bandLevelDb(x, 44100, 600, 8000, 0.01) - bandLevelDb(x, 44100, 20, 8000, 0.01);
    expect(hi(at(1))).toBeGreaterThan(hi(at(0.2)));
  });
});
