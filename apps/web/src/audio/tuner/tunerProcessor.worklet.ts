/// <reference lib="webworker" />
import { WindowAnalyzer, type WindowAnalyzerOptions, type PitchMessage } from './windowAnalyzer';

// O lib "DOM" do projeto não declara o escopo do AudioWorklet.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}
declare function registerProcessor(name: string, ctor: new (options?: never) => unknown): void;

const TUNER_PROCESSOR_NAME = 'cifrai-tuner';

class TunerProcessor extends AudioWorkletProcessor {
  private readonly analyzer: WindowAnalyzer;

  constructor(options?: { processorOptions?: WindowAnalyzerOptions }) {
    super();
    this.analyzer = new WindowAnalyzer(sampleRate, options?.processorOptions);
  }

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (channel !== undefined) {
      const result = this.analyzer.push(channel);
      if (result !== undefined) {
        const message: PitchMessage = { type: 'pitch', ...result };
        this.port.postMessage(message);
      }
    }
    return true;
  }
}

registerProcessor(TUNER_PROCESSOR_NAME, TunerProcessor);
