import { describe, expect, it } from 'vitest';
import {
  bandLevelDb,
  envelopeStats,
  harmonicLines,
  levelStats,
  measureFundamental,
  measureHarmonicPitch,
  metalMetrics,
  phoneSpeaker,
} from './lowEndAnalysis';
import {
  LOW_END_LEVEL_MATCH,
  LOW_END_VARIANT_IDS,
  ROUND1_IDS,
  ROUND2_IDS,
  renderLowEnd,
  type Round1Id,
  type Round2Id,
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
// Rodada 1 (KS) nos testes históricos; a rodada 2 (só baixo) tem o bloco próprio no fim.
const NEW_VARIANTS = ROUND1_IDS;
const ALL_VARIANTS = LOW_END_VARIANT_IDS.filter((v) => v !== 'current');
const BASS_NOTES = NOTES.filter((n) => n.instrument === 'bass');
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
      for (const variant of ALL_VARIANTS) {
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

  it('LOW_END_LEVEL_MATCH cobre todas as variantes; a rodada 2 no violão iguala a irmã da rodada 1', () => {
    for (const id of LOW_END_VARIANT_IDS) expect(LOW_END_LEVEL_MATCH[id].bass).toBeGreaterThan(0);
    const guitar = NOTES[4] as Note;
    const sibling: Record<Round2Id, Round1Id> = {
      bassRound: 'natural',
      bassWarm: 'presence',
      bassPhone: 'phone',
    };
    for (const id of ROUND2_IDS) {
      expect(LOW_END_LEVEL_MATCH[id].guitar).toBe(LOW_END_LEVEL_MATCH[sibling[id]].guitar);
      expect(render(id, guitar)).toEqual(render(sibling[id], guitar));
    }
  });
});

describe('baixo, rodada 2 (síntese modal, sem timbre metálico)', () => {
  const SIBLING: Record<Round2Id, Round1Id> = {
    bassRound: 'natural',
    bassWarm: 'presence',
    bassPhone: 'phone',
  };
  const metrics = new Map<string, ReturnType<typeof metalMetrics>>();
  function metricsOf(variant: LowEndVariantId, note: Note) {
    const key = `${variant}:${note.name}`;
    let m = metrics.get(key);
    if (m === undefined) {
      m = metalMetrics(render(variant, note), 44100, note.hz);
      metrics.set(key, m);
    }
    return m;
  }

  it.each([44100, 48000])('afinação: erro <= 1 cent em E1 A1 D2 G2 (%i Hz)', (sampleRate) => {
    const report: string[] = [];
    for (const variant of ROUND2_IDS) {
      for (const note of BASS_NOTES) {
        const f = measureFundamental(render(variant, note, sampleRate), sampleRate, note.hz);
        const err = cents(f, note.hz);
        report.push(`${variant} ${note.name} ${err.toFixed(3)}`);
        expect(Math.abs(err), `${variant} ${note.name}`).toBeLessThanOrEqual(1);
      }
    }
    if (process.env['SHOW_CENTS']) console.log(report.join('\n'));
  });

  it('sem clipping, normalizado, ataque imediato, fim em silêncio, cauda em queda', () => {
    for (const variant of ROUND2_IDS) {
      for (const note of BASS_NOTES) {
        const x = render(variant, note);
        const id = `${variant} ${note.name}`;
        let peak = 0;
        let finite = true;
        for (const v of x) {
          finite &&= Number.isFinite(v);
          peak = Math.max(peak, Math.abs(v));
        }
        expect(finite, id).toBe(true);
        expect(peak, id).toBeLessThanOrEqual(0.851);
        expect(peak, id).toBeGreaterThan(0.84);
        expect(x[0], id).toBeCloseTo(0, 3);
        expect(x[x.length - 1], id).toBeCloseTo(0, 3);
        const early = x.subarray(0, Math.floor(0.03 * 44100));
        expect(Math.max(...early.map(Math.abs)), id).toBeGreaterThan(0.1 * peak);
        const first = levelStats(x.subarray(Math.floor(0.3 * 44100)), 44100, 0.2).rmsDb;
        const late = levelStats(x.subarray(Math.floor(2.4 * 44100)), 44100, 0.2).rmsDb;
        expect(late, id).toBeLessThan(first - 3);
      }
    }
  });

  it('metalicidade menor que a rodada 1 (e que o som atual) em todas as notas do baixo', () => {
    const report: string[] = [];
    for (const variant of ROUND2_IDS) {
      for (const note of BASS_NOTES) {
        const m = metricsOf(variant, note);
        const old = metricsOf(SIBLING[variant], note);
        const current = metricsOf('current', note);
        const id = `${variant} ${note.name}`;
        report.push(
          `${id} centroide ${m.centroidHz.toFixed(0)} (r1 ${old.centroidHz.toFixed(0)}, atual ${current.centroidHz.toFixed(0)}) >1,2k ${m.highDb.toFixed(1)} (r1 ${old.highDb.toFixed(1)}) 7..16 ${m.upperDb.toFixed(1)} (r1 ${old.upperDb.toFixed(1)}) queda extra ${m.decayExcessDb.toFixed(1)} (r1 ${old.decayExcessDb.toFixed(1)})`,
        );
        expect(m.centroidHz, id).toBeLessThan(old.centroidHz);
        expect(m.highDb, id).toBeLessThan(old.highDb - 10);
        expect(m.highDb, id).toBeLessThan(-45);
        expect(m.upperDb, id).toBeLessThan(old.upperDb - 2);
        expect(m.upperDb, id).toBeLessThan(current.upperDb - 8);
        expect(m.decayExcessDb, id).toBeGreaterThan(old.decayExcessDb + 8);
        expect(m.decayExcessDb, id).toBeGreaterThan(10);
      }
    }
    if (process.env['SHOW_CENTS']) console.log(report.join('\n'));
  });

  it('fundamental dominante: nenhum harmônico 2..8 passa de +1,5 dB sobre ela', () => {
    for (const variant of ROUND2_IDS) {
      for (const note of BASS_NOTES) {
        const lines = harmonicLines(render(variant, note), 44100, note.hz, 8).slice(1);
        const limit = variant === 'bassPhone' ? 1.5 : 0.5;
        expect(Math.max(...lines.map((l) => l.relativeDb)), `${variant} ${note.name}`).toBeLessThan(
          limit,
        );
      }
    }
  });

  it('presença no celular: bassPhone tem mais energia acima de 180 Hz que bassRound; todas a menos de 12 dB do atual', () => {
    const report: string[] = [];
    for (const note of BASS_NOTES) {
      const spk = (variant: LowEndVariantId) => {
        const x = render(variant, note);
        const gain = 20 * Math.log10(LOW_END_LEVEL_MATCH[variant].bass);
        return levelStats(phoneSpeaker(x, 44100), 44100).rmsDb + gain;
      };
      report.push(
        `${note.name} RMS no alto-falante com nivelamento: atual ${spk('current').toFixed(1)} ${ROUND2_IDS.map((v) => `${v} ${spk(v).toFixed(1)}`).join(' ')}`,
      );
      expect(spk('bassPhone'), note.name).toBeGreaterThan(spk('bassRound') + 1);
      expect(spk('bassWarm'), note.name).toBeGreaterThan(spk('bassRound'));
      for (const variant of ROUND2_IDS)
        expect(spk(variant), `${variant} ${note.name}`).toBeGreaterThan(spk('current') - 12);
    }
    if (process.env['SHOW_CENTS']) console.log(report.join('\n'));
  });

  it('inarmonicidade mínima: 8º parcial entre 0 e +5 cents; envelope com t20 entre 0,8 e 4,5 s', () => {
    for (const variant of ROUND2_IDS) {
      for (const note of BASS_NOTES) {
        const id = `${variant} ${note.name}`;
        const line = harmonicLines(render(variant, note), 44100, note.hz, 8)[7];
        expect(line?.stretchCents ?? 99, id).toBeGreaterThan(0);
        expect(line?.stretchCents ?? 99, id).toBeLessThan(5);
        const env = envelopeStats(render(variant, note), 44100);
        expect(env.attackS, id).toBeLessThan(0.5);
        expect(env.t20S ?? 5, id).toBeGreaterThan(0.8);
        expect(env.t20S ?? 5, id).toBeLessThan(4.5);
      }
    }
  });

  it('determinística; rejeita entrada inválida; velocity suave é mais escuro', () => {
    const note = BASS_NOTES[0] as Note;
    for (const variant of ROUND2_IDS) {
      const again = renderLowEnd(variant, {
        frequency: note.hz,
        sampleRate: 44100,
        instrument: 'bass',
      });
      expect(again, variant).toEqual(render(variant, note));
    }
    expect(() =>
      renderLowEnd('bassRound', { frequency: 41.2, sampleRate: 0, instrument: 'bass' }),
    ).toThrow(RangeError);
    const at = (velocity: number) =>
      renderLowEnd('bassWarm', { frequency: 98, sampleRate: 44100, instrument: 'bass', velocity });
    const centroid = (x: Float32Array) => metalMetrics(x, 44100, 98).centroidHz;
    expect(centroid(at(1))).toBeGreaterThan(centroid(at(0.2)));
  });

  it('custo de síntese por nota (mínimo de 5 execuções, ms) abaixo de 80 ms', () => {
    const report: string[] = [];
    for (const variant of ROUND2_IDS) {
      for (const note of [BASS_NOTES[0], BASS_NOTES[3]] as Note[]) {
        let best = Infinity;
        for (let i = 0; i < 5; i += 1) {
          const t0 = performance.now();
          renderLowEnd(variant, { frequency: note.hz, sampleRate: 48000, instrument: 'bass' });
          best = Math.min(best, performance.now() - t0);
        }
        report.push(`${variant} ${note.name} ${best.toFixed(1)} ms`);
        expect(best, `${variant} ${note.name}`).toBeLessThan(80);
      }
    }
    if (process.env['SHOW_CENTS']) console.log(report.join('\n'));
  });
});
