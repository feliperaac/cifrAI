import { analyzePitch, type PitchOptions, type PitchReading } from './pitch';

export interface WindowAnalyzerOptions {
  /** Amostras da janela de análise (>= 2048 + sampleRate/70). Padrão 4096. */
  frameSize?: number;
  /** Amostras entre análises. 2048 ≈ 43 ms a 48 kHz (~23 leituras/s). */
  hop?: number;
  pitch?: PitchOptions;
}

/** Mensagem postada pelo worklet para a thread principal. */
export interface PitchMessage {
  type: 'pitch';
  reading: PitchReading | null;
  /** Melhor candidato mesmo rejeitado (clareza baixa); alimenta o modo diagnóstico. */
  candidate: PitchReading | null;
  /** RMS da janela analisada (0..1). */
  rms: number;
  /**
   * Duração do cálculo em ms (diagnóstico de CPU). No worklet não há `performance`, então é
   * medida com `Date.now()`: valor inteiro (resolução de 1 ms), não-viesado na média.
   */
  computeMs: number;
  /** Duração de um bloco de áudio em ms (128 amostras = 2,67 ms a 48 kHz): o prazo do cálculo. */
  blockMs: number;
}

export type Clock = () => number;

/**
 * `performance` não existe no AudioWorkletGlobalScope (o cálculo media 0,0 ms no celular).
 * `Date.now()` existe em qualquer escopo; com resolução de 1 ms, cada medida erra em até 1 ms
 * para mais ou para menos, mas a média sobre várias janelas converge para o tempo real.
 */
export const defaultClock: Clock = () =>
  typeof performance === 'undefined' ? Date.now() : performance.now();

/**
 * Acumula blocos de 128 amostras do AudioWorklet num buffer circular e roda o detector a cada `hop`.
 * Separado do processor para ser testável sem AudioWorkletGlobalScope.
 */
export class WindowAnalyzer {
  private readonly ring: Float32Array;
  private readonly window: Float32Array;
  private readonly hop: number;
  private readonly pitch: PitchOptions;
  private write = 0;
  private filled = 0;
  private sinceLast = 0;

  constructor(
    private readonly sampleRate: number,
    options: WindowAnalyzerOptions = {},
    private readonly now: Clock = defaultClock,
  ) {
    const frameSize = options.frameSize ?? 4096;
    this.ring = new Float32Array(frameSize);
    this.window = new Float32Array(frameSize);
    this.hop = options.hop ?? 2048;
    this.pitch = options.pitch ?? {};
  }

  /** Devolve uma leitura (ou null = sem tom) quando completa um hop; `undefined` caso contrário. */
  push(block: Float32Array): Omit<PitchMessage, 'type'> | undefined {
    const n = this.ring.length;
    for (let i = 0; i < block.length; i += 1) {
      this.ring[this.write] = block[i] ?? 0;
      this.write = (this.write + 1) % n;
    }
    this.filled = Math.min(n, this.filled + block.length);
    this.sinceLast += block.length;
    if (this.filled < n || this.sinceLast < this.hop) return undefined;
    this.sinceLast = 0;

    const tail = n - this.write;
    this.window.set(this.ring.subarray(this.write), 0);
    this.window.set(this.ring.subarray(0, this.write), tail);

    const t0 = this.now();
    const { reading, candidate, rms } = analyzePitch(this.window, this.sampleRate, this.pitch);
    const computeMs = this.now() - t0;
    return { reading, candidate, rms, computeMs, blockMs: (block.length / this.sampleRate) * 1000 };
  }
}
