import workletUrl from './tunerProcessor.worklet.ts?worker&url';
import { createMicPitchSource, type PitchSource } from './micCapture';

export { detectPitch, requiredWindow, rms, DEFAULT_PITCH_OPTIONS } from './pitch';
export type { PitchOptions, PitchReading } from './pitch';
export * from './tuning';
export { WindowAnalyzer } from './windowAnalyzer';
export type { PitchMessage, WindowAnalyzerOptions } from './windowAnalyzer';
export { createMicPitchSource, MicError, TUNER_AUDIO_CONSTRAINTS } from './micCapture';
export type { MicErrorCode, PitchSource, PitchSourceHandlers } from './micCapture';

/** Fonte de pitch real (microfone + worklet empacotado pelo Vite). Importe via `lazy`. */
export const createTunerPitchSource = (): PitchSource =>
  createMicPitchSource({ workletUrl, processorName: 'cifrai-tuner' });
