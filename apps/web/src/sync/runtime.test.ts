import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createProgressStore } from '../progress/progressStore';
import { NetworkError } from './apiClient';
import { requestPersistentStorage } from './persist';
import {
  clearAccountData,
  configureSyncRuntime,
  discardGuestProgress,
  noteLocalWrite,
  startFreshGuest,
  type SyncRuntime,
} from './runtime';
import { scopeOf } from './session';
import { createWebLock, type SyncLock } from './syncEngine';
import { startSyncTriggers, type TriggerEnv } from './triggers';
import { addLesson, fakeApi, snapshotOf, syncState } from './testSupport';
import { createMemoryStorage } from './storage';

let rt: SyncRuntime;
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-11-15T15:00:00.000Z') });
  rt = configureSyncRuntime({
    storage: createMemoryStorage(),
    api: fakeApi(),
    engine: { lock: async (fn) => ({ ran: true, value: await fn() }), isOnline: () => true },
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('logout e limpeza (para a F1-24)', () => {
  it('clearAccountData apaga a conta e volta a convidado, preservando o convidado', async () => {
    await rt.session.getState().signIn('u1');
    await addLesson(rt.storage, 'guest');
    const sent = await addLesson(rt.storage, 'account');
    await rt.storage.resolve(
      'account',
      { accepted: [sent], rejected: [] },
      '2026-11-15T15:00:00.000Z',
    );
    await rt.storage.writeMeta('snapshot', { snapshot: snapshotOf() });
    const identity = await rt.storage.identity();

    expect(await clearAccountData()).toEqual({ ok: true });
    expect(rt.session.getState()).toMatchObject({ mode: 'guest', userId: null });
    expect(await rt.storage.counts()).toEqual({ guest: 1, account: 0, quarantined: 0 });
    expect(await rt.storage.readMeta('snapshot')).toBeUndefined();
    expect(await rt.storage.identity()).toEqual(identity);
    expect(rt.engine.status.getState()).toMatchObject({ mode: 'guest', pending: 0 });
  });

  it('com eventos NÃO enviados recusa limpar, a menos que o descarte seja explícito', async () => {
    await rt.session.getState().signIn('u1');
    await addLesson(rt.storage, 'account');
    expect(await clearAccountData()).toEqual({ ok: false, pending: 1 });
    expect((await rt.storage.counts()).account).toBe(1);
    expect(rt.session.getState().mode).toBe('account');

    expect(await clearAccountData({ discardPending: true })).toEqual({ ok: true });
    expect((await rt.storage.counts()).account).toBe(0);
  });

  it('startFreshGuest apaga tudo e gera guestId e deviceId novos', async () => {
    await rt.session.getState().signIn('u1');
    await addLesson(rt.storage, 'guest');
    await addLesson(rt.storage, 'account');
    const before = await rt.storage.identity();
    await startFreshGuest();
    expect(rt.session.getState()).toMatchObject({ mode: 'guest', userId: null });
    expect(await rt.storage.counts()).toEqual({ guest: 0, account: 0, quarantined: 0 });
    const after = await rt.storage.identity();
    expect(after.deviceId).not.toBe(before.deviceId);
    expect(after.guestId).not.toBe(before.guestId);
  });

  it('discardGuestProgress (prompt "descartar") apaga só o convidado', async () => {
    await addLesson(rt.storage, 'guest');
    await addLesson(rt.storage, 'account');
    await discardGuestProgress();
    expect(await rt.storage.counts()).toMatchObject({ guest: 0, account: 1 });
  });

  it('a sessão persiste: ao reabrir (load) o app volta em modo conta', async () => {
    await rt.session.getState().signIn('u1');
    const next = configureSyncRuntime({ storage: rt.storage, api: fakeApi() });
    expect(next.session.getState().mode).toBe('guest');
    await next.session.getState().load();
    expect(next.session.getState()).toMatchObject({ mode: 'account', userId: 'u1', loaded: true });
  });
});

describe('integração: progresso + sync sem XP duplicado', () => {
  function setup(fetchSnapshot: { fail: boolean }) {
    let serverXp = 0;
    const seen = new Set<string>();
    const api = fakeApi(
      (req) =>
        req.events.map((event) => {
          const id = event['eventId'] as string;
          if (!seen.has(id)) {
            seen.add(id);
            serverXp += 20;
          }
          return { eventId: id, status: 'accepted' as const };
        }),
      () => {
        if (fetchSnapshot.fail) throw new NetworkError();
        return snapshotOf({
          state: syncState({ xpTotal: serverXp, todayXp: serverXp, stateVersion: seen.size + 1 }),
          lessons: [
            {
              lessonId: 'u01.l01',
              completions: seen.size,
              bestScore: 100,
              firstCompletedAt: '2026-11-15T15:00:00.000Z',
              lastCompletedAt: '2026-11-15T15:00:00.000Z',
            },
          ],
          history: [
            {
              date: '2026-11-15',
              xp: serverXp,
              lessonsCompleted: seen.size,
              goalXp: 20,
              goalMet: serverXp >= 20,
              countsForStreak: true,
            },
          ],
        });
      },
    );
    return {
      api,
      runtime: configureSyncRuntime({
        storage: createMemoryStorage(),
        api,
        engine: {
          lock: async (fn) => ({ ran: true, value: await fn() }),
          isOnline: () => true,
          random: () => 0.5,
          timeZone: () => 'America/Rio_Branco',
        },
      }),
    };
  }

  it('estimativa antes do sync = estado do servidor depois: nunca 40', async () => {
    const { runtime } = setup({ fail: false });
    await runtime.session.getState().signIn('u1');
    const progress = createProgressStore({
      storage: runtime.storage,
      scope: () => scopeOf(runtime.session.getState().mode),
      now: () => new Date(),
      timeZone: () => 'America/Rio_Branco',
    });
    await progress.getState().load();
    const outcome = await progress.getState().recordLessonCompleted({
      eventId: '0b1c2d3e-4f50-4162-8374-95a6b7c8d9e0',
      lesson: { id: 'u01.l01', xp: 20 },
      exercisesTotal: 2,
      exercisesCorrect: 2,
      durationSeconds: 30,
    });
    expect(outcome).toMatchObject({ status: 'added', awardedXp: 20, totalXp: 20 });
    expect(progress.getState().summary.totalXp).toBe(20);

    await runtime.engine.run('manual');
    await vi.waitFor(() => expect(progress.getState().summary.totalXp).toBe(20));
    expect(progress.getState().summary).toMatchObject({ todayXp: 20, lessonsCompleted: 1 });
    expect(await runtime.storage.listUnreflected()).toEqual([]);
  });

  it('se o GET do estado falhar após aceitar, o XP continua 20 (confirmado fica por cima)', async () => {
    const flag = { fail: true };
    const { runtime } = setup(flag);
    await runtime.session.getState().signIn('u1');
    const progress = createProgressStore({
      storage: runtime.storage,
      scope: () => 'account',
      now: () => new Date(),
      timeZone: () => 'America/Rio_Branco',
    });
    await progress.getState().recordLessonCompleted({
      eventId: '0b1c2d3e-4f50-4162-8374-95a6b7c8d9e0',
      lesson: { id: 'u01.l01', xp: 20 },
      exercisesTotal: 2,
      exercisesCorrect: 2,
      durationSeconds: 30,
    });
    await progress.getState().load();
    await runtime.engine.run('manual');
    expect(runtime.engine.status.getState().status).toBe('error');
    await vi.waitFor(() => expect(progress.getState().summary.totalXp).toBe(20));

    flag.fail = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(runtime.engine.status.getState().status).toBe('idle'));
    expect(progress.getState().summary.totalXp).toBe(20);
  });
});

describe('noteLocalWrite', () => {
  it('agenda o sync por debounce e pede armazenamento persistente uma vez', async () => {
    const persist = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('navigator', {
      ...globalThis.navigator,
      storage: { persist, persisted: () => Promise.resolve(false) },
      onLine: true,
    });
    try {
      await rt.session.getState().signIn('u1');
      await addLesson(rt.storage, 'account');
      noteLocalWrite();
      noteLocalWrite();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(rt.engine.status.getState().pending).toBe(0);
      expect(persist).toHaveBeenCalledTimes(1);
      expect(rt.engine.status.getState().persisted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('requestPersistentStorage', () => {
  it('sem a API devolve null; com ela, true/false; já persistente não repete o pedido', async () => {
    expect(await requestPersistentStorage(undefined)).toBeNull();
    expect(
      await requestPersistentStorage({
        persist: () => Promise.resolve(false),
        persisted: () => Promise.resolve(false),
      }),
    ).toBe(false);
    const persist = vi.fn().mockResolvedValue(true);
    expect(
      await requestPersistentStorage({ persist, persisted: () => Promise.resolve(true) }),
    ).toBe(true);
    expect(persist).not.toHaveBeenCalled();
    expect(
      await requestPersistentStorage({
        persist: () => Promise.reject(new Error('x')),
        persisted: () => Promise.resolve(false),
      }),
    ).toBeNull();
  });
});

describe('createWebLock', () => {
  const run = (lock: SyncLock) => lock(() => Promise.resolve('ok'));

  it('sem Web Locks executa direto (o servidor é idempotente)', async () => {
    vi.stubGlobal('navigator', {});
    try {
      expect(await run(createWebLock())).toEqual({ ran: true, value: 'ok' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('com Web Locks usa ifAvailable e não executa se outra aba tem o lock', async () => {
    const request = vi.fn(
      (_name: string, _opts: unknown, cb: (lock: unknown) => Promise<unknown>) => cb(null),
    );
    vi.stubGlobal('navigator', { locks: { request } });
    try {
      expect(await run(createWebLock('x'))).toEqual({ ran: false });
      expect(request).toHaveBeenCalledWith('x', { ifAvailable: true }, expect.any(Function));
      request.mockImplementation((_n, _o, cb) => cb({ name: 'x' }));
      expect(await run(createWebLock('x'))).toEqual({ ran: true, value: 'ok' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('gatilhos', () => {
  function env() {
    const handlers: Record<string, () => void> = {};
    const intervals: (() => void)[] = [];
    const state = { visibilityState: 'visible' };
    const triggerEnv: TriggerEnv = {
      win: {
        addEventListener: (type, fn) => void (handlers[type] = fn),
        removeEventListener: (type) => void delete handlers[type],
      },
      doc: {
        get visibilityState() {
          return state.visibilityState;
        },
        addEventListener: (type, fn) => void (handlers[type] = fn),
        removeEventListener: (type) => void delete handlers[type],
      },
      setInterval: (fn) => intervals.push(fn),
      clearInterval: () => intervals.splice(0),
    };
    return { handlers, intervals, state, triggerEnv };
  }

  it('start, online, aba visível e intervalo disparam o sync; aba oculta não', async () => {
    await rt.session.getState().signIn('u1');
    const run = vi.spyOn(rt.engine, 'run');
    const e = env();
    const stop = startSyncTriggers(rt.engine, e.triggerEnv, 60_000);
    expect(run).toHaveBeenLastCalledWith('start');
    e.handlers['online']?.();
    expect(run).toHaveBeenLastCalledWith('online');
    e.handlers['visibilitychange']?.();
    expect(run).toHaveBeenLastCalledWith('visible');

    run.mockClear();
    e.state.visibilityState = 'hidden';
    e.handlers['visibilitychange']?.();
    e.intervals[0]?.();
    expect(run).not.toHaveBeenCalled();
    e.state.visibilityState = 'visible';
    e.intervals[0]?.();
    expect(run).toHaveBeenCalledWith('interval');

    e.handlers['offline']?.();
    expect(rt.engine.status.getState().status).toBe('offline');
    stop();
    expect(e.handlers['online']).toBeUndefined();
  });
});
