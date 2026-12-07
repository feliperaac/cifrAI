import { describe, expect, it } from 'vitest';
import {
  envelopeStats,
  harmonicLines,
  levelStats,
  measureFundamental,
  measureHarmonicPitch,
  phoneSpeaker,
} from './lowEndAnalysis';

const SR = 44100;

function sine(hz: number, seconds: number, amplitude = 0.5, decay = 0): Float32Array {
  const out = new Float32Array(Math.floor(seconds * SR));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / SR) * Math.exp((-decay * i) / SR);
  }
  return out;
}

describe('lowEndAnalysis', () => {
  it('mede a frequência de uma senoide de 41,2 Hz com erro < 0,5 cent (periodicidade)', () => {
    const f = measureFundamental(sine(41.2, 2), SR, 41.2);
    expect(Math.abs(1200 * Math.log2(f / 41.2))).toBeLessThan(0.5);
  });

  it('pitch pelos harmônicos 3 e 4 quando a fundamental não existe, erro < 0,5 cent', () => {
    const a = sine(55 * 3, 2, 0.4);
    const b = sine(55 * 4, 2, 0.3);
    const sum = a.map((v, i) => v + (b[i] ?? 0));
    const f = measureHarmonicPitch(sum, SR, 55, [3, 4]);
    expect(Math.abs(1200 * Math.log2(f / 55))).toBeLessThan(0.5);
  });

  it('níveis: senoide de pico 0,5 tem RMS ~ -9 dBFS e crest ~ 3 dB', () => {
    const stats = levelStats(sine(100, 2), SR);
    expect(stats.peakDb).toBeCloseTo(-6.02, 1);
    expect(stats.rmsDb).toBeCloseTo(-9.03, 1);
    expect(stats.crestDb).toBeCloseTo(3.01, 1);
  });

  it('harmônicos: relativo à fundamental e sem inarmonicidade numa soma exata', () => {
    const a = sine(82.41, 2, 0.4);
    const b = sine(82.41 * 2, 2, 0.2);
    const sum = a.map((v, i) => v + (b[i] ?? 0));
    const [h1, h2] = harmonicLines(sum, SR, 82.41, 2);
    expect(h1?.relativeDb).toBeCloseTo(0, 1);
    expect(h2?.relativeDb).toBeCloseTo(-6.02, 0);
    expect(Math.abs(h2?.stretchCents ?? 99)).toBeLessThan(0.5);
  });

  it('simulação de alto-falante: corta >= 30 dB em 41 Hz e preserva 1 kHz', () => {
    const low = levelStats(phoneSpeaker(sine(41.2, 2), SR), SR, 1.5);
    const high = levelStats(phoneSpeaker(sine(1000, 2), SR), SR, 1.5);
    expect(low.rmsDb).toBeLessThan(-9 - 30);
    expect(high.rmsDb).toBeCloseTo(-9.03, 0);
  });

  it('envelope: tempo até cair 20 dB de uma senoide amortecida', () => {
    // decay 2,3 /s => -20 dB (x0,1) em ln(10)/2,3 = 1 s
    const { t20S } = envelopeStats(sine(100, 3, 0.5, Math.LN10), SR);
    expect(t20S).not.toBeNull();
    expect(t20S ?? 0).toBeGreaterThan(0.85);
    expect(t20S ?? 0).toBeLessThan(1.15);
  });
});
