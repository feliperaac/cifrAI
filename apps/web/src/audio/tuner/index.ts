import workletUrl from './tunerProcessor.worklet.ts?worker&url';
import { createMicPitchSource, type PitchSource } from './micCapture';
import { analyzerSettingsFor } from './pitch';
import { detectionRange, INSTRUMENTS, type FretMode, type InstrumentId } from './tuning';
import type { WindowAnalyzerOptions } from './windowAnalyzer';

export {
  analyzePitch,
  analyzerSettingsFor,
  detectPitch,
  requiredWindow,
  rms,
  DEFAULT_PITCH_OPTIONS,
} from './pitch';
export type { PitchDetail, PitchOptions, PitchReading } from './pitch';
export * from './tuning';
export { A4_STORAGE_KEY, loadReferencePitch, saveReferencePitch } from './referencePitch';
export { WindowAnalyzer } from './windowAnalyzer';
export type { PitchMessage, WindowAnalyzerOptions } from './windowAnalyzer';
export { createMicPitchSource, MicError, TUNER_AUDIO_CONSTRAINTS } from './micCapture';
export type { MicErrorCode, PitchDetailInfo, PitchSource, PitchSourceHandlers } from './micCapture';

/**
 * Opções de análise (janela + faixa do detector) para instrumento e modo de casa.
 * Passe a `createTunerPitchSource({ analyzer })` ao (re)criar a fonte ao trocar de instrumento
 * ou de casa (o worklet lê as opções só na criação). `sampleRate` padrão 48 kHz; a janela de
 * 4096 amostras serve também a 44,1 kHz.
 */
export function tunerAnalyzerOptions(
  instrument: InstrumentId = 'guitar',
  fret: FretMode = 'open',
  sampleRate = 48000,
): WindowAnalyzerOptions {
  const { frameSize, pitch } = analyzerSettingsFor(
    sampleRate,
    detectionRange(INSTRUMENTS[instrument], fret),
  );
  return { frameSize, hop: 2048, pitch };
}

/** Fonte de pitch real (microfone + worklet empacotado pelo Vite). Importe via `lazy`. */
export const createTunerPitchSource = (
  options: { analyzer?: WindowAnalyzerOptions } = {},
): PitchSource =>
  createMicPitchSource({
    workletUrl,
    processorName: 'cifrai-tuner',
    ...(options.analyzer ? { analyzer: options.analyzer } : {}),
  });

export {
  createReferenceTone,
  openStringChord,
  REPEAT_COUNT,
  REPEAT_INTERVAL_MS,
} from './referenceTone';
export type { ReferenceTone } from './referenceTone';
export { useReferenceTone } from './useReferenceTone';
export type { ReferenceToneControls } from './useReferenceTone';
