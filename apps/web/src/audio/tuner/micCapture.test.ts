import { describe, expect, it, vi } from 'vitest';
import { createMicPitchSource, MicError, TUNER_AUDIO_CONSTRAINTS } from './micCapture';

class FakeTrack {
  stopped = false;
  onended: (() => void) | null = null;
  stop() {
    this.stopped = true;
  }
}

function setup(opts: { getUserMedia?: () => Promise<unknown>; state?: string } = {}) {
  const track = new FakeTrack();
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const getUserMedia = vi.fn(opts.getUserMedia ?? (() => Promise.resolve(stream)));
  const port: { onmessage: ((e: { data: unknown }) => void) | null } = { onmessage: null };
  const node = { port, connect: vi.fn((n: unknown) => n), disconnect: vi.fn() };
  const ctx = {
    state: opts.state ?? 'running',
    resume: vi.fn(() => Promise.resolve()),
    close: vi.fn(() => Promise.resolve()),
    audioWorklet: { addModule: vi.fn(() => Promise.resolve()) },
    createMediaStreamSource: vi.fn(() => ({ connect: vi.fn() })),
    createGain: vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn((n: unknown) => n) })),
    destination: {},
  };
  vi.stubGlobal('AudioWorkletNode', function () {
    return node;
  });
  const source = createMicPitchSource({
    mediaDevices: { getUserMedia } as unknown as MediaDevices,
    createContext: () => ctx as unknown as AudioContext,
    workletUrl: '/w.js',
    processorName: 'cifrai-tuner',
    isSecureContext: true,
  });
  return { source, track, getUserMedia, ctx, port };
}

describe('createMicPitchSource', () => {
  it('pede o microfone com filtros desligados, repassa leituras e libera tudo no stop', async () => {
    const { source, track, getUserMedia, ctx, port } = setup({ state: 'suspended' });
    const onReading = vi.fn();
    await source.start({ onReading });
    expect(getUserMedia).toHaveBeenCalledWith(TUNER_AUDIO_CONSTRAINTS);
    expect(TUNER_AUDIO_CONSTRAINTS).toEqual({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    expect(ctx.resume).toHaveBeenCalled();
    expect(ctx.audioWorklet.addModule).toHaveBeenCalledWith('/w.js');
    port.onmessage?.({
      data: {
        type: 'pitch',
        reading: { frequency: 110, clarity: 0.9 },
        candidate: { frequency: 110, clarity: 0.9 },
        rms: 0.02,
        computeMs: 1,
      },
    });
    expect(onReading).toHaveBeenCalledWith({ frequency: 110, clarity: 0.9 }, 1, {
      candidate: { frequency: 110, clarity: 0.9 },
      rms: 0.02,
    });
    expect(source.running).toBe(true);
    await source.stop();
    expect(track.stopped).toBe(true);
    expect(ctx.close).toHaveBeenCalled();
    expect(source.running).toBe(false);
    await source.stop();
  });

  it.each([
    ['NotAllowedError', 'permission-denied'],
    ['NotFoundError', 'no-device'],
    ['NotReadableError', 'device-busy'],
    ['Weird', 'failed'],
  ])('mapeia %s para %s', async (name, code) => {
    const err = Object.assign(new Error('x'), { name });
    const { source } = setup({ getUserMedia: () => Promise.reject(err) });
    await expect(source.start({ onReading: vi.fn() })).rejects.toMatchObject({ code });
    expect(source.running).toBe(false);
  });

  it('sem mediaDevices ou fora de contexto seguro', async () => {
    const a = createMicPitchSource({
      mediaDevices: undefined,
      workletUrl: '',
      processorName: 'x',
      isSecureContext: true,
    });
    await expect(a.start({ onReading: vi.fn() })).rejects.toMatchObject({ code: 'unsupported' });
    const b = createMicPitchSource({ workletUrl: '', processorName: 'x', isSecureContext: false });
    await expect(b.start({ onReading: vi.fn() })).rejects.toBeInstanceOf(MicError);
  });

  it('falha ao carregar o worklet libera o microfone', async () => {
    const { source, track, ctx } = setup();
    ctx.audioWorklet.addModule.mockRejectedValueOnce(new Error('404'));
    await expect(source.start({ onReading: vi.fn() })).rejects.toMatchObject({ code: 'failed' });
    expect(track.stopped).toBe(true);
  });

  it('trilha encerrada de fora chama onEnded e libera', async () => {
    const { source, track } = setup();
    const onEnded = vi.fn();
    await source.start({ onReading: vi.fn(), onEnded });
    track.onended?.();
    await vi.waitFor(() => expect(onEnded).toHaveBeenCalled());
    expect(source.running).toBe(false);
  });
});
