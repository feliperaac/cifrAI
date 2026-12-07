import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultClock, WindowAnalyzer } from './windowAnalyzer';

const SR = 48000;
const tone = (n: number): Float32Array =>
  Float32Array.from({ length: n }, (_, i) => 0.2 * Math.sin((2 * Math.PI * 110 * i) / SR));

/** Alimenta blocos de 128 amostras até sair a primeira análise. */
function firstAnalysis(analyzer: WindowAnalyzer) {
  const x = tone(SR);
  for (let i = 0; i + 128 <= x.length; i += 128) {
    const out = analyzer.push(x.subarray(i, i + 128));
    if (out) return out;
  }
  throw new Error('sem análise');
}

afterEach(() => vi.unstubAllGlobals());

describe('WindowAnalyzer: tempo de cálculo e prazo', () => {
  it('mede com o relógio injetado e informa o bloco de áudio (128 amostras a 48 kHz = 2,67 ms)', () => {
    let calls = 0;
    const clock = () => (calls++ === 0 ? 100 : 103);
    const out = firstAnalysis(new WindowAnalyzer(SR, {}, clock));
    expect(out.computeMs).toBe(3);
    expect(out.blockMs).toBeCloseTo(2.667, 3);
  });

  it('sem `performance` (AudioWorkletGlobalScope) mede com Date.now(): inteiro, nunca fixo em 0 por falta de relógio', () => {
    vi.stubGlobal('performance', undefined);
    const dateNow = vi.spyOn(Date, 'now');
    dateNow.mockReturnValueOnce(5000).mockReturnValueOnce(5002);
    expect(defaultClock()).toBe(5000);
    expect(defaultClock()).toBe(5002);
    dateNow.mockReturnValueOnce(7000).mockReturnValueOnce(7002);
    const out = firstAnalysis(new WindowAnalyzer(SR));
    expect(out.computeMs).toBe(2);
    dateNow.mockRestore();
  });

  it('com `performance` usa o relógio de alta resolução', () => {
    const out = firstAnalysis(new WindowAnalyzer(SR));
    expect(out.computeMs).toBeGreaterThanOrEqual(0);
    expect(out.computeMs).toBeLessThan(500);
  });
});
