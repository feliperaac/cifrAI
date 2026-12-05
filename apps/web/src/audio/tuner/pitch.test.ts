import { describe, expect, it } from 'vitest';
import { STRING_VOICES, synthesizePluck } from '../karplusStrong';
import { detectPitch, requiredWindow } from './pitch';
import { WindowAnalyzer } from './windowAnalyzer';
import { centsBetween, STANDARD_STRINGS } from './tuning';

const FRAME = 4096;

function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a * 1664525 + 1013904223) >>> 0;
    return a / 4294967296;
  };
}

function tone(
  f: number,
  sr: number,
  harmonics: readonly number[] = [1],
  n = FRAME,
  amp = 0.3,
): Float32Array {
  const out = new Float32Array(n);
  const norm = harmonics.reduce((s, h) => s + Math.abs(h), 0);
  for (let i = 0; i < n; i += 1) {
    let v = 0;
    harmonics.forEach((h, k) => {
      v += h * Math.sin(2 * Math.PI * f * (k + 1) * (i / sr) + k * 0.7);
    });
    out[i] = (amp * v) / norm;
  }
  return out;
}

const withNoise = (x: Float32Array, level: number, seed = 3): Float32Array => {
  const r = rng(seed);
  return x.map((v) => v + (r() * 2 - 1) * level);
};

const RATES = [44100, 48000];

describe('detectPitch: sinais sintéticos', () => {
  for (const sr of RATES) {
    for (const s of STANDARD_STRINGS) {
      it(`senoide pura, corda ${s.number} (${s.note}) a ${sr} Hz: erro < 1 cent`, () => {
        const r = detectPitch(tone(s.frequency, sr), sr);
        expect(r).not.toBeNull();
        expect(Math.abs(centsBetween(r?.frequency ?? 1, s.frequency))).toBeLessThan(1);
        expect(r?.clarity).toBeGreaterThan(0.95);
      });

      it(`harmônicos fortes + ruído, corda ${s.number} a ${sr} Hz: sem erro de oitava`, () => {
        const sig = withNoise(tone(s.frequency, sr, [0.6, 1, 0.9, 0.7, 0.4]), 0.02);
        const r = detectPitch(sig, sr);
        expect(r).not.toBeNull();
        expect(Math.abs(centsBetween(r?.frequency ?? 1, s.frequency))).toBeLessThan(2);
      });

      it(`fundamental fraca (2º harmônico dominante), corda ${s.number} a ${sr} Hz`, () => {
        const r = detectPitch(tone(s.frequency, sr, [0.35, 1, 0.5, 0.3]), sr);
        expect(r).not.toBeNull();
        expect(Math.abs(centsBetween(r?.frequency ?? 1, s.frequency))).toBeLessThan(2);
      });
    }
  }

  it('desafinado ±10 e ±30 cents é medido com erro < 1 cent (todas as cordas)', () => {
    for (const s of STANDARD_STRINGS) {
      for (const off of [-30, -10, 10, 30]) {
        const f = s.frequency * 2 ** (off / 1200);
        const r = detectPitch(tone(f, 48000, [1, 0.5, 0.3]), 48000);
        expect(Math.abs(centsBetween(r?.frequency ?? 1, f)), `${s.note} ${off}`).toBeLessThan(1);
      }
    }
  });

  it('cobre até E5 (659 Hz) e A5 sem erro grosseiro', () => {
    for (const f of [659.26, 880]) {
      const r = detectPitch(tone(f, 48000, [1, 0.4]), 48000);
      expect(Math.abs(centsBetween(r?.frequency ?? 1, f))).toBeLessThan(2);
    }
  });

  it('silêncio, ruído branco e sinal baixo demais devolvem null', () => {
    const r = rng(9);
    for (const sr of RATES) {
      expect(detectPitch(new Float32Array(FRAME), sr)).toBeNull();
      expect(
        detectPitch(
          Float32Array.from({ length: FRAME }, () => (r() * 2 - 1) * 0.3),
          sr,
        ),
      ).toBeNull();
      expect(detectPitch(tone(110, sr, [1], FRAME, 0.001), sr)).toBeNull();
    }
  });

  it('ruído rosa/grave aleatório não gera leitura', () => {
    const r = rng(11);
    let acc = 0;
    const x = Float32Array.from({ length: FRAME }, () => {
      acc = acc * 0.98 + (r() * 2 - 1) * 0.05;
      return acc;
    });
    expect(detectPitch(x, 48000)).toBeNull();
  });

  it('janela curta demais devolve null em vez de lixo', () => {
    expect(detectPitch(tone(82.41, 48000, [1], 1500), 48000)).toBeNull();
    expect(requiredWindow(48000)).toBeLessThanOrEqual(FRAME);
  });
});

describe('detectPitch: Karplus-Strong', () => {
  for (const sr of RATES) {
    it(`6 cordas, várias posições do decaimento, a ${sr} Hz: erro < 1 cent (vs. afinação real da voz)`, () => {
      const lines: string[] = [];
      for (const s of STANDARD_STRINGS) {
        const voice = STRING_VOICES[s.index];
        if (voice === undefined) throw new Error('voz');
        const buf = synthesizePluck(s.frequency, sr, voice);
        const truth = s.frequency * 2 ** (voice.detuneCents / 1200);
        let worst = 0;
        for (const startSec of [0.05, 0.3, 0.6, 0.7]) {
          const start = Math.floor(startSec * sr);
          const r = detectPitch(buf.subarray(start, start + FRAME), sr);
          expect(r, `${s.note} @${startSec}s`).not.toBeNull();
          const err = Math.abs(centsBetween(r?.frequency ?? 1, truth));
          worst = Math.max(worst, err);
          expect(err, `${s.note} @${startSec}s`).toBeLessThan(1);
        }
        lines.push(`${sr} ${s.note} pior ${worst.toFixed(3)} cents`);
      }
      if (process.env['SHOW_CENTS']) console.log(lines.join('\n'));
    });
  }

  it('Karplus-Strong com ruído de fundo continua sem erro de oitava', () => {
    const sr = 48000;
    for (const s of STANDARD_STRINGS) {
      const voice = STRING_VOICES[s.index];
      if (voice === undefined) throw new Error('voz');
      const buf = synthesizePluck(s.frequency, sr, voice);
      const start = Math.floor(0.2 * sr);
      const sig = withNoise(buf.slice(start, start + FRAME), 0.03, s.index + 1);
      const r = detectPitch(sig, sr);
      const truth = s.frequency * 2 ** (voice.detuneCents / 1200);
      expect(Math.abs(centsBetween(r?.frequency ?? 1, truth)), s.note).toBeLessThan(3);
    }
  });
});

describe('WindowAnalyzer (blocos de 128 amostras, como no worklet)', () => {
  it('só emite após encher a janela e a cada hop; leitura correta', () => {
    const sr = 48000;
    const sig = tone(110, sr, [1, 0.5], 16384);
    const analyzer = new WindowAnalyzer(sr, { frameSize: 4096, hop: 2048 });
    const emitted: number[] = [];
    for (let i = 0; i + 128 <= sig.length; i += 128) {
      const out = analyzer.push(sig.subarray(i, i + 128));
      if (out) emitted.push(i + 128);
      if (out?.reading) expect(Math.abs(centsBetween(out.reading.frequency, 110))).toBeLessThan(1);
    }
    expect(emitted[0]).toBe(4096);
    expect(emitted[1]).toBe(6144);
    expect(emitted.length).toBe(7);
  });
});

describe('orçamento de CPU', () => {
  // Orçamento: uma análise (janela 4096) deve custar < 6 ms no Node/CI e < 50% do hop
  // (2048 amostras = 42,7 ms a 48 kHz) em aparelho real. Valores medidos vão no relatório.
  it('latência por janela dentro do orçamento', () => {
    const sr = 48000;
    const sig = withNoise(tone(82.41, sr, [1, 0.8, 0.6]), 0.01);
    detectPitch(sig, sr);
    const times: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      detectPitch(sig, sr);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const median = times[10] ?? 0;
    if (process.env['SHOW_CENTS'])
      console.log(`mediana ${median.toFixed(2)} ms, max ${times[19]?.toFixed(2)} ms`);
    expect(median).toBeLessThan(6);
  });
});
