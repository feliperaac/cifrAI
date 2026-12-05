import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockContext } from '../mockAudio';
import { disposeAudio, preloadEngineModule } from '../session';
import { REPEAT_COUNT, REPEAT_INTERVAL_MS } from './referenceTone';
import { useReferenceTone } from './useReferenceTone';

function stubContext(initial: 'running' | 'suspended' = 'suspended') {
  const mock = createMockContext(initial);
  vi.stubGlobal(
    'AudioContext',
    vi.fn(function () {
      return mock.ctx;
    }),
  );
  return mock;
}

async function press(result: { current: { playString: (n: number) => void } }, n: number) {
  await act(async () => {
    result.current.playString(n);
    await vi.advanceTimersByTimeAsync(0);
  });
}

describe('useReferenceTone', () => {
  beforeEach(async () => {
    await preloadEngineModule();
    disposeAudio();
    vi.useFakeTimers();
  });
  afterEach(() => {
    disposeAudio();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('retoma o contexto, dedilha, repete e volta a null no fim da janela', async () => {
    const mock = stubContext();
    const { result } = renderHook(() => useReferenceTone());
    await press(result, 4);
    expect(mock.ctx.resumeCalls).toBe(1);
    expect(result.current.playingString).toBe(4);
    expect(mock.started).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(REPEAT_INTERVAL_MS * (REPEAT_COUNT - 1)));
    expect(mock.started).toHaveLength(REPEAT_COUNT);
    expect(result.current.playingString).toBe(4);
    await act(() => vi.advanceTimersByTimeAsync(REPEAT_INTERVAL_MS));
    expect(result.current.playingString).toBeNull();
  });

  it('stop zera o estado e cancela repetições', async () => {
    const mock = stubContext('running');
    const { result } = renderHook(() => useReferenceTone());
    await press(result, 6);
    act(() => result.current.stop());
    expect(result.current.playingString).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(REPEAT_INTERVAL_MS * 10));
    expect(mock.started).toHaveLength(1);
  });

  it('contexto que não retoma: erro suspended e playingString null', async () => {
    const mock = stubContext();
    mock.ctx.resume = () => Promise.resolve();
    const { result } = renderHook(() => useReferenceTone());
    await press(result, 1);
    expect(result.current.error).toBe('suspended');
    expect(result.current.playingString).toBeNull();
    expect(mock.started).toHaveLength(0);
  });

  it('sem Web Audio: erro unsupported', async () => {
    vi.stubGlobal('AudioContext', undefined);
    const { result } = renderHook(() => useReferenceTone());
    await press(result, 1);
    expect(result.current.error).toBe('unsupported');
  });

  it('ao desmontar não restam timers', async () => {
    stubContext('running');
    const { result, unmount } = renderHook(() => useReferenceTone());
    await press(result, 5);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
