import { detectPitch, type PitchOptions, type PitchReading } from './pitch';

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
  /** Duração do cálculo em ms (diagnóstico de CPU), se `performance` existir. */
  computeMs: number;
}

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
  ) {
    const frameSize = options.frameSize ?? 4096;
    this.ring = new Float32Array(frameSize);
    this.window = new Float32Array(frameSize);
    this.hop = options.hop ?? 2048;
    this.pitch = options.pitch ?? {};
  }

  /** Devolve uma leitura (ou null = sem tom) quando completa um hop; `undefined` caso contrário. */
  push(block: Float32Array): { reading: PitchReading | null; computeMs: number } | undefined {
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

    const t0 = typeof performance === 'undefined' ? 0 : performance.now();
    const reading = detectPitch(this.window, this.sampleRate, this.pitch);
    const computeMs = typeof performance === 'undefined' ? 0 : performance.now() - t0;
    return { reading, computeMs };
  }
}
