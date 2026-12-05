import { STRING_VOICES, type StringVoice } from './karplusStrong';

/**
 * Voz do baixo (E1 41 Hz .. G2 98 Hz): a da 6ª corda do violão, sem micro-desafinação (a
 * referência precisa ser exata) e com sustentação maior (cordas graves duram mais).
 */
export const LOW_END_VOICE: StringVoice = {
  ...(STRING_VOICES[0] as StringVoice),
  detuneCents: 0,
  t60: 4.5,
};

/**
 * Alto-falante de celular quase não reproduz < 150 Hz: a fundamental do E1 (41 Hz) some e o som
 * vira "tec". Saturação suave (tanh) gera harmônicos 2..8 que o ouvido usa para inferir a
 * fundamental (fundamental ausente), sem mudar o período do sinal, portanto sem mudar o pitch.
 * Pico renormalizado para o nível original.
 */
export function enhanceLowEnd(samples: Float32Array, drive = 8): void {
  let peak = 0;
  for (const v of samples) peak = Math.max(peak, Math.abs(v));
  if (peak === 0) return;
  const norm = peak / Math.tanh(drive);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = Math.tanh((drive * (samples[i] ?? 0)) / peak) * norm;
  }
}
