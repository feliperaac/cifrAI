import { describe, expect, it } from 'vitest';
import {
  envelopeStats,
  highEnergyDb,
  metalMetrics,
  spectralCentroidHz,
  upperDecayExcessDb,
  upperPartialsDb,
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
  describe('métricas de metalicidade', () => {
    const F0 = 55;
    /** Série harmônica com amplitude 1/k e decaimento (nepers/s) próprio dos parciais 7..16. */
    function series(upperDecay: number, upperGain = 1): Float32Array {
      const out = new Float32Array(3 * SR);
      for (let k = 1; k <= 16; k += 1) {
        const upper = k >= 7;
        const amp = (upper ? upperGain : 1) / k;
        const decay = upper ? upperDecay : 0.2;
        for (let i = 0; i < out.length; i += 1) {
          out[i] =
            (out[i] ?? 0) +
            amp * Math.sin((2 * Math.PI * F0 * k * i) / SR) * Math.exp((-decay * i) / SR);
        }
      }
      return out;
    }

    it('centroide de uma senoide é a sua frequência', () => {
      expect(spectralCentroidHz(sine(220, 1.5), SR)).toBeGreaterThan(215);
      expect(spectralCentroidHz(sine(220, 1.5), SR)).toBeLessThan(225);
    });

    it('energia acima de 1,2 kHz re fundamental: senoide em 2 kHz a -20 dB', () => {
      const a = sine(F0, 1.5, 0.5);
      const b = sine(2000, 1.5, 0.05);
      const sum = a.map((v, i) => v + (b[i] ?? 0));
      expect(highEnergyDb(sum, SR, F0)).toBeGreaterThan(-21);
      expect(highEnergyDb(sum, SR, F0)).toBeLessThan(-19);
    });

    it('potência dos parciais 7..16 re fundamental bate com a soma teórica', () => {
      // sum_{k=7..16} 1/k^2 = 0,0955 => -10,2 dB (sem decaimento relevante com decay ~0)
      expect(upperPartialsDb(series(0.2), SR, F0, 0.1)).toBeGreaterThan(-11.5);
      expect(upperPartialsDb(series(0.2), SR, F0, 0.1)).toBeLessThan(-9);
    });

    it('queda extra dos agudos: mede o decaimento diferencial (+-3 dB)', () => {
      // agudos 3,45 nepers/s a mais que a fundamental (0,2) = 30 dB/s de diferença em potência 2x
      const expected = ((3.45 - 0.2) * 20) / Math.LN10;
      const measured = upperDecayExcessDb(series(3.45), SR, F0);
      expect(Math.abs(measured - expected)).toBeLessThan(3);
      expect(upperDecayExcessDb(series(0.2), SR, F0)).toBeLessThan(2);
    });

    it('metalMetrics junta as quatro medidas e diferencia som metálico de som redondo', () => {
      const metallic = metalMetrics(series(0.2, 3), SR, F0);
      const round = metalMetrics(series(5, 0.5), SR, F0);
      expect(round.centroidHz).toBeLessThan(metallic.centroidHz);
      expect(round.upperDb).toBeLessThan(metallic.upperDb);
      expect(round.decayExcessDb).toBeGreaterThan(metallic.decayExcessDb + 10);
    });
  });
});
