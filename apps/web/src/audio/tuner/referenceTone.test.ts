import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chordToNotes } from '../chordNotes';
import { createMockContext } from '../mockAudio';
import { createWebAudioEngine } from '../webAudioEngine';
import { detectPitch } from './pitch';
import {
  createReferenceTone,
  openStringChord,
  REPEAT_COUNT,
  REPEAT_INTERVAL_MS,
} from './referenceTone';
import { centsBetween, STANDARD_STRINGS } from './tuning';

describe('openStringChord', () => {
  it('uma única nota solta na corda pedida', () => {
    for (let n = 1; n <= 6; n++) {
      const notes = chordToNotes(openStringChord(n)!);
      expect(notes).toHaveLength(1);
      expect(notes[0]?.stringNumber).toBe(n);
      expect(notes[0]?.fret).toBe(0);
    }
  });

  it('rejeita corda inválida', () => {
    for (const n of [0, 7, 1.5, NaN]) expect(openStringChord(n)).toBeNull();
  });
});

describe('som real da corda (mesmo engine dos acordes)', () => {
  it.each(STANDARD_STRINGS.map((s) => [s.number, s.note, s.frequency] as const))(
    'corda %i (%s): detectPitch mede a nota com erro < 5 cents',
    (number, _note, target) => {
      const mock = createMockContext();
      let captured: Float32Array | null = null;
      mock.ctx.createBuffer = (_c: number, length: number) =>
        ({
          length,
          copyToChannel: (s: Float32Array) => {
            captured = s;
          },
        }) as never;
      createWebAudioEngine(mock.asContext()).playChord(openStringChord(number)!);
      expect(mock.started).toHaveLength(1);
      expect(captured).not.toBeNull();
      const samples = (captured as unknown as Float32Array).subarray(4000, 4000 + 12000);
      const reading = detectPitch(samples, mock.ctx.sampleRate);
      expect(reading).not.toBeNull();
      expect(Math.abs(centsBetween(reading!.frequency, target))).toBeLessThan(5);
    },
  );
});

describe('createReferenceTone (repetição)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const pluck = vi.fn(() => Promise.resolve());
    const silence = vi.fn();
    const onEnded = vi.fn();
    const onError = vi.fn();
    const tone = createReferenceTone({ pluck, silence, onEnded, onError });
    return { pluck, silence, onEnded, onError, tone };
  }

  it('dedilha na hora, repete a cada intervalo e encerra após o total', () => {
    const { pluck, onEnded, tone } = setup();
    expect(tone.play(5)).toBe(true);
    expect(pluck).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(REPEAT_INTERVAL_MS);
    expect(pluck).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(REPEAT_INTERVAL_MS * (REPEAT_COUNT - 2));
    expect(pluck).toHaveBeenCalledTimes(REPEAT_COUNT);
    expect(onEnded).not.toHaveBeenCalled();
    vi.advanceTimersByTime(REPEAT_INTERVAL_MS);
    expect(onEnded).toHaveBeenCalledWith(5);
    vi.advanceTimersByTime(REPEAT_INTERVAL_MS * 10);
    expect(pluck).toHaveBeenCalledTimes(REPEAT_COUNT);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop cancela repetições e abafa, sem avisar fim natural', () => {
    const { pluck, silence, onEnded, tone } = setup();
    tone.play(1);
    tone.stop();
    expect(silence).toHaveBeenCalled();
    vi.advanceTimersByTime(REPEAT_INTERVAL_MS * 10);
    expect(pluck).toHaveBeenCalledTimes(1);
    expect(onEnded).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('mesma corda recomeça a contagem; outra corda substitui (um timer só)', () => {
    const { pluck, tone } = setup();
    tone.play(3);
    vi.advanceTimersByTime(REPEAT_INTERVAL_MS * 3);
    expect(pluck).toHaveBeenCalledTimes(4);
    tone.play(3);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(REPEAT_INTERVAL_MS * (REPEAT_COUNT - 1));
    expect(pluck).toHaveBeenCalledTimes(4 + REPEAT_COUNT);
    tone.play(6);
    expect(vi.getTimerCount()).toBe(1);
    const last = pluck.mock.calls.at(-1) as unknown as [{ chord: { frets: number[] } }];
    expect(last[0].chord.frets).toEqual([0, -1, -1, -1, -1, -1]);
  });

  it('erro do pluck encerra a janela e reporta', async () => {
    const { onError, tone, pluck } = setup();
    pluck.mockImplementation(() => Promise.reject(new Error('x')));
    tone.play(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('baixo: nota solta sem acorde, frequência exata; corda 5 do baixo é inválida', () => {
    const { pluck, tone } = setup();
    expect(tone.play(4, 'bass')).toBe(true);
    const [note] = pluck.mock.calls[0] as unknown as [
      { instrument: string; frequency: number; chord: unknown },
    ];
    expect(note.instrument).toBe('bass');
    expect(note.chord).toBeNull();
    expect(note.frequency).toBeCloseTo(41.2034, 3);
    expect(tone.play(5, 'bass')).toBe(false);
  });

  it('corda inválida não toca', () => {
    const { pluck, tone } = setup();
    expect(tone.play(9)).toBe(false);
    expect(pluck).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
