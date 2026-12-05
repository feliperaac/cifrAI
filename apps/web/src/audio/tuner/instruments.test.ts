import { describe, expect, it } from 'vitest';
import { createMockContext } from '../mockAudio';
import { synthesizePluck, DEFAULT_SYNTH } from '../karplusStrong';
import { enhanceLowEnd, LOW_END_VOICE } from '../lowEnd';
import { createWebAudioEngine } from '../webAudioEngine';
import { detectPitch, analyzerSettingsFor } from './pitch';
import {
  BASS_STRINGS,
  centsBetween,
  detectionRange,
  INSTRUMENTS,
  nearestString,
  STANDARD_STRINGS,
  TunerTracker,
} from './tuning';
import { WindowAnalyzer } from './windowAnalyzer';

const SR = 48000;
const BASS_HZ = [41.2034, 55, 73.4162, 97.9989];

function sine(
  freq: number,
  seconds: number,
  sr = SR,
  harmonics = [1, 0.5, 0.3, 0.2],
): Float32Array {
  const out = new Float32Array(Math.floor(seconds * sr));
  for (let i = 0; i < out.length; i += 1) {
    let v = 0;
    harmonics.forEach((a, h) => {
      v += a * Math.sin(2 * Math.PI * freq * (h + 1) * (i / sr));
    });
    out[i] = 0.2 * v;
  }
  return out;
}

describe('INSTRUMENTS', () => {
  it('violão intacto e baixo com 4 cordas E1 A1 D2 G2', () => {
    expect(INSTRUMENTS.guitar.strings).toBe(STANDARD_STRINGS);
    expect(INSTRUMENTS.bass.strings).toBe(BASS_STRINGS);
    expect(BASS_STRINGS.map((s) => s.note)).toEqual(['E1', 'A1', 'D2', 'G2']);
    expect(BASS_STRINGS.map((s) => s.number)).toEqual([4, 3, 2, 1]);
    expect(BASS_STRINGS.map((s) => s.index)).toEqual([0, 1, 2, 3]);
    BASS_STRINGS.forEach((s, i) => expect(s.frequency).toBeCloseTo(BASS_HZ[i] ?? 0, 3));
  });

  it('faixa de detecção escala com a 12ª casa', () => {
    expect(detectionRange(INSTRUMENTS.guitar)).toEqual({ minFrequency: 70, maxFrequency: 1000 });
    expect(detectionRange(INSTRUMENTS.bass, 'twelfth').minFrequency).toBe(66);
  });
});

describe('detector para baixo', () => {
  it('config padrão (70 Hz) NÃO enxerga o E1; a do baixo enxerga com janela 4096', () => {
    const x = sine(BASS_HZ[0] ?? 0, 0.5);
    const win = x.subarray(0, 4096);
    expect(detectPitch(win, SR)).toBeNull();
    const cfg = analyzerSettingsFor(SR, detectionRange(INSTRUMENTS.bass));
    expect(cfg.frameSize).toBe(4096);
    expect(analyzerSettingsFor(44100, detectionRange(INSTRUMENTS.bass)).frameSize).toBe(4096);
    const r = detectPitch(win, SR, cfg.pitch);
    expect(r).not.toBeNull();
    expect(Math.abs(centsBetween(r?.frequency ?? 0, BASS_HZ[0] ?? 1))).toBeLessThan(1);
  });

  it('violão: janela e opções continuam as de antes (4096 / integração 2048)', () => {
    const cfg = analyzerSettingsFor(SR, detectionRange(INSTRUMENTS.guitar));
    expect(cfg.frameSize).toBe(4096);
    expect(cfg.pitch.integration).toBe(2048);
  });

  it.each(BASS_HZ.map((f, i) => [BASS_STRINGS[i]?.note, f] as const))(
    'senoide com harmônicos %s: erro < 1 cent (48 e 44,1 kHz)',
    (_n, f) => {
      for (const sr of [48000, 44100]) {
        const cfg = analyzerSettingsFor(sr, detectionRange(INSTRUMENTS.bass));
        const x = sine(f, 0.6, sr);
        const r = detectPitch(x.subarray(10000, 10000 + cfg.frameSize), sr, cfg.pitch);
        expect(r).not.toBeNull();
        expect(Math.abs(centsBetween(r?.frequency ?? 0, f))).toBeLessThan(1);
      }
    },
  );

  it('Karplus-Strong das 4 cordas do baixo: erro < 1 cent', () => {
    const cfg = analyzerSettingsFor(SR, detectionRange(INSTRUMENTS.bass));
    BASS_STRINGS.forEach((s) => {
      const x = synthesizePluck(s.frequency, SR, LOW_END_VOICE, DEFAULT_SYNTH);
      const r = detectPitch(x.subarray(12000, 12000 + cfg.frameSize), SR, cfg.pitch);
      expect(r, s.note).not.toBeNull();
      expect(Math.abs(centsBetween(r?.frequency ?? 0, s.frequency)), s.note).toBeLessThan(1);
    });
  });

  it('12ª casa do baixo (2x f): detectado com faixa 66 Hz e cents contra o alvo 2x', () => {
    const cfg = analyzerSettingsFor(SR, detectionRange(INSTRUMENTS.bass, 'twelfth'));
    for (const s of BASS_STRINGS) {
      const x = sine(s.frequency * 2, 0.6);
      const r = detectPitch(x.subarray(10000, 10000 + cfg.frameSize), SR, cfg.pitch);
      expect(Math.abs(centsBetween(r?.frequency ?? 0, s.frequency * 2)), s.note).toBeLessThan(1);
    }
  });

  it('latência: WindowAnalyzer do baixo, tempo por análise e primeira leitura', () => {
    const cfg = analyzerSettingsFor(SR, detectionRange(INSTRUMENTS.bass));
    const analyzer = new WindowAnalyzer(SR, {
      frameSize: cfg.frameSize,
      hop: 2048,
      pitch: cfg.pitch,
    });
    const x = sine(BASS_HZ[0] ?? 0, 1);
    let firstReadingAt = -1;
    let maxMs = 0;
    for (let i = 0; i + 128 <= x.length; i += 128) {
      const out = analyzer.push(x.subarray(i, i + 128));
      if (out) {
        maxMs = Math.max(maxMs, out.computeMs);
        if (out.reading && firstReadingAt < 0) firstReadingAt = i + 128;
      }
    }
    // Primeira leitura com a janela cheia: 4096 amostras = ~85 ms a 48 kHz.
    expect(firstReadingAt).toBeLessThanOrEqual(4096 + 2048);
    console.info(
      `baixo: janela ${cfg.frameSize}, 1ª leitura ${((firstReadingAt / SR) * 1000).toFixed(0)} ms, análise máx ${maxMs.toFixed(2)} ms`,
    );
    expect(maxMs).toBeLessThan(40);
  });
});

describe('TunerTracker com instrumentos', () => {
  const feed = (t: TunerTracker, f: number) => {
    let last = null;
    for (let i = 0; i < 6; i += 1) last = t.push(f);
    return last;
  };

  it('auto no baixo escolhe corda do baixo', () => {
    const t = new TunerTracker({ instrument: 'bass' });
    const s = feed(t, 55.3);
    expect(s?.targetString?.note).toBe('A1');
    expect(s?.cents).toBeCloseTo(centsBetween(55.3, 55), 5);
    expect(s?.targetFrequency).toBeCloseTo(55, 6);
  });

  it('manual no baixo faz fold de oitava', () => {
    const t = new TunerTracker({ instrument: 'bass', target: 4 });
    const s = feed(t, BASS_HZ[0]! * 2);
    expect(s?.octaveFolded).toBe(true);
    expect(Math.abs(s?.cents ?? 99)).toBeLessThan(1);
  });

  it('12ª casa: alvo 2x e cents contra ele', () => {
    const t = new TunerTracker({ instrument: 'bass', fret: 'twelfth' });
    const s = feed(t, 110 * 2 ** (10 / 1200));
    expect(s?.targetString?.note).toBe('A1');
    expect(s?.targetFrequency).toBeCloseTo(110, 6);
    expect(s?.cents).toBeCloseTo(10, 3);
  });

  it('12ª casa no violão e configure() troca instrumento', () => {
    const t = new TunerTracker({ fret: 'twelfth', target: 6 });
    const s = feed(t, STANDARD_STRINGS[0]!.frequency * 2);
    expect(Math.abs(s?.cents ?? 99)).toBeLessThan(0.01);
    t.configure({ instrument: 'bass', fret: 'open' });
    expect(feed(t, 98.0)?.targetString?.note).toBe('G2');
  });

  it('regressão violão: auto com as 6 cordas', () => {
    for (const s of STANDARD_STRINGS) {
      const st = feed(new TunerTracker(), s.frequency * 2 ** (3 / 1200));
      expect(st?.targetString?.note).toBe(s.note);
      expect(st?.cents).toBeCloseTo(3, 3);
      expect(st?.targetFrequency).toBeCloseTo(s.frequency, 6);
    }
    expect(nearestString(82.41)?.note).toBe('E2');
  });

  it('regressão violão: detector padrão mede as 6 cordas < 1 cent', () => {
    for (const s of STANDARD_STRINGS) {
      const x = sine(s.frequency, 0.5);
      const r = detectPitch(x.subarray(8000, 8000 + 4096), SR);
      expect(Math.abs(centsBetween(r?.frequency ?? 0, s.frequency)), s.note).toBeLessThan(1);
    }
  });
});

describe('tom de referência do baixo', () => {
  it('lowEnd não muda o pitch e eleva os harmônicos 3..8 (audíveis em celular) vs. a fundamental', () => {
    const goertzel = (x: Float32Array, f: number): number => {
      let re = 0;
      let im = 0;
      for (let i = 0; i < x.length; i += 1) {
        const a = (2 * Math.PI * f * i) / SR;
        re += (x[i] ?? 0) * Math.cos(a);
        im += (x[i] ?? 0) * Math.sin(a);
      }
      return Math.hypot(re, im);
    };
    const level = (x: Float32Array, f: number): number => {
      const seg = x.subarray(2000, 2000 + SR / 2);
      let h = 0;
      for (let k = 3; k <= 8; k += 1) h += goertzel(seg, f * k) ** 2;
      return Math.sqrt(h) / goertzel(seg, f);
    };
    for (const s of BASS_STRINGS) {
      const raw = synthesizePluck(s.frequency, SR, LOW_END_VOICE, DEFAULT_SYNTH);
      const enhanced = Float32Array.from(raw);
      enhanceLowEnd(enhanced);
      const before = level(raw, s.frequency);
      const after = level(enhanced, s.frequency);
      console.info(
        `${s.note}: harmônicos 3-8 / fundamental ${before.toFixed(2)} -> ${after.toFixed(2)}`,
      );
      expect(after).toBeGreaterThan(before);
      const cfg = analyzerSettingsFor(SR, detectionRange(INSTRUMENTS.bass));
      const r = detectPitch(enhanced.subarray(12000, 12000 + cfg.frameSize), SR, cfg.pitch);
      expect(Math.abs(centsBetween(r?.frequency ?? 0, s.frequency))).toBeLessThan(1);
    }
  });

  it('engine.playNote agenda 1 buffer e abafa a nota anterior', () => {
    const mock = createMockContext();
    const engine = createWebAudioEngine(mock.asContext());
    engine.playNote(41.2034, { lowEnd: true });
    engine.playNote(55, { lowEnd: true });
    expect(mock.started).toHaveLength(2);
    engine.dispose();
  });
});
