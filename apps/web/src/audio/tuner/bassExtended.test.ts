import { describe, expect, it, vi } from 'vitest';
import { analyzerSettingsFor, detectPitch } from './pitch';
import { createReferenceTone } from './referenceTone';
import { runAnalyzer, synthesizeMicPluck } from './testing/syntheticPluck';
import {
  BASS5_STRINGS,
  BASS6_STRINGS,
  BASS_STRINGS,
  centsBetween,
  detectionRange,
  INSTRUMENTS,
  isBassInstrument,
  TunerTracker,
  type InstrumentId,
} from './tuning';

const SR = 48000;
const EXTENDED: readonly InstrumentId[] = ['bass5', 'bass6'];

describe('baixo de 5 e 6 cordas: afinação', () => {
  it('B0 E1 A1 D2 G2 (5) e + C3 (6), numeração n..1', () => {
    expect(BASS5_STRINGS.map((s) => s.note)).toEqual(['B0', 'E1', 'A1', 'D2', 'G2']);
    expect(BASS5_STRINGS.map((s) => s.number)).toEqual([5, 4, 3, 2, 1]);
    expect(BASS6_STRINGS.map((s) => s.note)).toEqual(['B0', 'E1', 'A1', 'D2', 'G2', 'C3']);
    expect(BASS6_STRINGS.map((s) => s.number)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(BASS5_STRINGS[0]?.frequency).toBeCloseTo(30.8677, 3);
    expect(BASS6_STRINGS[5]?.frequency).toBeCloseTo(130.8128, 3);
    // as 4 cordas comuns têm as mesmas frequências do baixo de 4 cordas
    expect(BASS5_STRINGS.slice(1).map((s) => s.frequency)).toEqual(
      BASS_STRINGS.map((s) => s.frequency),
    );
  });

  it('baixo de 4 cordas intacto e isBassInstrument', () => {
    expect(INSTRUMENTS.bass.strings).toBe(BASS_STRINGS);
    expect(INSTRUMENTS.bass.minFrequency).toBe(33);
    expect(isBassInstrument('bass')).toBe(true);
    expect(isBassInstrument('bass6')).toBe(true);
    expect(isBassInstrument('guitar')).toBe(false);
  });

  it('tracker: auto e manual (corda 5 = B0 no bass5; 6 = B0 no bass6; 1 = C3 no bass6)', () => {
    const feed = (t: TunerTracker, f: number) => {
      let last = null;
      for (let i = 0; i < 6; i += 1) last = t.push(f);
      return last;
    };
    const auto = feed(new TunerTracker({ instrument: 'bass5' }), 30.8677 * 2 ** (8 / 1200));
    expect(auto?.targetString?.note).toBe('B0');
    expect(auto?.cents).toBeCloseTo(8, 0);
    expect(feed(new TunerTracker({ instrument: 'bass6', target: 6 }), 30.8677)?.inTune).toBe(true);
    const c3 = feed(new TunerTracker({ instrument: 'bass6' }), 130.8128);
    expect(c3?.targetString?.number).toBe(1);
    expect(c3?.inTune).toBe(true);
    const tw = feed(new TunerTracker({ instrument: 'bass5', fret: 'twelfth' }), 61.7354);
    expect(tw?.targetString?.note).toBe('B0');
    expect(tw?.inTune).toBe(true);
  });
});

describe('detector: B0 e C3', () => {
  const sine = (f: number, sr: number, n: number) => {
    const out = new Float32Array(n);
    [1, 0.7, 0.5, 0.3].forEach((a, h) => {
      for (let i = 0; i < n; i += 1)
        out[i] = (out[i] ?? 0) + 0.15 * a * Math.sin((2 * Math.PI * f * (h + 1) * i) / sr);
    });
    return out;
  };

  it.each(['bass5', 'bass6'] as const)('%s: janela e faixa a partir de 25 Hz', (id) => {
    const range = detectionRange(INSTRUMENTS[id]);
    expect(range.minFrequency).toBe(25);
    expect(analyzerSettingsFor(SR, range).frameSize).toBe(5120);
    expect(analyzerSettingsFor(44100, range).frameSize).toBeLessThanOrEqual(5120);
    expect(analyzerSettingsFor(SR, detectionRange(INSTRUMENTS.bass)).frameSize).toBe(4096);
  });

  it('todas as cordas de bass6, senoide com harmônicos, +-30 cents, 48 e 44,1 kHz: erro < 1 cent', () => {
    for (const sr of [48000, 44100]) {
      const cfg = analyzerSettingsFor(sr, detectionRange(INSTRUMENTS.bass6));
      for (const s of BASS6_STRINGS) {
        for (const detune of [-30, 0, 30]) {
          const f = s.frequency * 2 ** (detune / 1200);
          const r = detectPitch(
            sine(f, sr, 20000).subarray(10000, 10000 + cfg.frameSize),
            sr,
            cfg.pitch,
          );
          expect(r, `${s.note} ${detune}`).not.toBeNull();
          expect(
            Math.abs(centsBetween(r?.frequency ?? 0, f)),
            `${s.note} ${detune} ${sr}`,
          ).toBeLessThan(1);
        }
      }
    }
  });

  it('12ª casa de B0 (61,7 Hz) com a faixa 50..1200', () => {
    const cfg = analyzerSettingsFor(SR, detectionRange(INSTRUMENTS.bass5, 'twelfth'));
    const f = 61.7354;
    const r = detectPitch(sine(f, SR, 20000).subarray(10000, 10000 + cfg.frameSize), SR, cfg.pitch);
    expect(Math.abs(centsBetween(r?.frequency ?? 0, f))).toBeLessThan(1);
  });

  it.each(EXTENDED)(
    '%s: pluck sintético de celular (hp 100 Hz + ruído): 0,3-0,55 s: erro mediano < 6 cents, sem oitava',
    (id) => {
      const inst = INSTRUMENTS[id];
      const opts = analyzerSettingsFor(SR, detectionRange(inst));
      for (const s of inst.strings) {
        for (const detune of [-25, 0, 25]) {
          const f = s.frequency * 2 ** (detune / 1200);
          const pluck = synthesizeMicPluck({
            f0: f,
            sampleRate: SR,
            level: 0.15,
            highPassHz: 100,
            noiseRms: 0.004,
            ringSec: 2.3,
          });
          const readings = runAnalyzer(pluck, SR, {
            frameSize: opts.frameSize,
            hop: 2048,
            pitch: opts.pitch,
          }).filter((r) => r.t > 0.3 && r.t < 0.55 && r.frequency !== null);
          expect(readings.length, `${s.note} ${detune}`).toBeGreaterThan(5);
          const errs = readings.map((r) => centsBetween(r.frequency ?? 0, f)).sort((a, b) => a - b);
          const med = errs[Math.floor(errs.length / 2)] ?? 99;
          const worst = Math.max(...errs.map(Math.abs));
          expect(Math.abs(med), `${s.note} ${detune} mediana`).toBeLessThan(6);
          expect(worst, `${s.note} ${detune} pior`).toBeLessThan(60);
        }
      }
    },
    60_000,
  );
});

describe('tom de referência: bass5/bass6', () => {
  const setup = () => {
    vi.useFakeTimers();
    const pluck = vi.fn(() => Promise.resolve());
    const tone = createReferenceTone({ pluck, silence: vi.fn() });
    return { pluck, tone };
  };
  const firstNote = (pluck: ReturnType<typeof setup>['pluck']) =>
    (pluck.mock.calls[0] as unknown as [{ frequency: number; fret: string; chord: unknown }])[0];

  it('B0 aberta, B0 na 12ª (2x) e C3; corda inexistente é inválida', () => {
    const { pluck, tone } = setup();
    expect(tone.play(5, 'bass5')).toBe(true);
    expect(firstNote(pluck).frequency).toBeCloseTo(30.8677, 3);
    expect(firstNote(pluck).chord).toBeNull();
    expect(tone.play(5, 'bass5', 'twelfth')).toBe(true);
    const twelfth = (pluck.mock.calls[1] as unknown as [{ frequency: number; fret: string }])[0];
    expect(twelfth.frequency).toBeCloseTo(61.7354, 3);
    expect(twelfth.fret).toBe('twelfth');
    expect(tone.play(1, 'bass6')).toBe(true);
    expect((pluck.mock.calls[2] as unknown as [{ frequency: number }])[0].frequency).toBeCloseTo(
      130.8128,
      3,
    );
    expect(tone.play(6, 'bass5')).toBe(false);
    expect(tone.play(6, 'bass')).toBe(false);
    tone.dispose();
    vi.useRealTimers();
  });

  it('violão ignora twelfth e o baixo de 4 cordas segue igual', () => {
    const { pluck, tone } = setup();
    tone.play(6, 'guitar', 'twelfth');
    expect(firstNote(pluck).frequency).toBeCloseTo(82.4069, 3);
    tone.play(4, 'bass');
    expect((pluck.mock.calls[1] as unknown as [{ frequency: number }])[0].frequency).toBeCloseTo(
      41.2034,
      3,
    );
    tone.dispose();
    vi.useRealTimers();
  });
});
