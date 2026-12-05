import { randomUUID } from 'node:crypto';
import type { AuthUser, SyncRequest } from '@cifrai/shared';
import { describe, expect, it } from 'vitest';
import { createMemoryProgressStore } from '../test-support/memory-progress-store.js';
import { testCatalog } from '../test-support/test-catalog.js';
import { ProgressService } from './service.js';

const NOW = new Date('2026-11-15T15:00:00.000Z');
const HOUR = 3_600_000;
const user = (id = randomUUID()): AuthUser => ({
  id,
  email: 'x@example.invalid',
  displayName: null,
  timezone: 'America/Rio_Branco',
  locale: 'pt-BR',
  leftHanded: false,
  createdAt: '2026-09-01T00:00:00.000Z',
});

let seq = 0;
function lessonEvent(deviceId: string, lessonId: string, at: Date) {
  seq += 1;
  return {
    eventId: randomUUID(),
    type: 'lesson.completed',
    schemaVersion: 1,
    payload: { lessonId, exercisesTotal: 5, exercisesCorrect: 4, durationSeconds: 100 },
    contentVersion: 'dev',
    deviceId,
    clientSeq: seq,
    clientTs: at.toISOString(),
    clientTz: 'America/Rio_Branco',
  };
}

function setup(now: Date = NOW) {
  const memory = createMemoryProgressStore();
  const service = new ProgressService({
    store: memory.store,
    catalog: testCatalog(),
    now: () => now,
  });
  const request = (deviceId: string, events: object[]): SyncRequest => ({
    deviceId,
    sentAt: now.toISOString(),
    events: events as SyncRequest['events'],
  });
  return { memory, service, request };
}

const shuffle = <T>(items: T[], rnd: () => number): T[] => {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
};
const lcg = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

/** Projecao comparavel: tudo que o ADR chama de projecoes, sem `stateVersion` (conta lotes). */
function projection(memory: ReturnType<typeof createMemoryProgressStore>, userId: string) {
  const d = memory.data();
  const state: Record<string, unknown> = { ...d.states.get(userId)! };
  delete state.stateVersion;
  return {
    state,
    activity: [...d.activity]
      .filter(([k]) => k.startsWith(userId))
      .map(([k, v]) => [k.split('|')[1], v])
      .sort(),
    lessons: [...d.lessons]
      .filter(([k]) => k.startsWith(userId))
      .map(([k, v]) => [k.split('|')[1], v])
      .sort(),
  };
}

describe('ProgressService: propriedade de ordem (criterio 3 do ADR-0002)', () => {
  it('permutacoes e divisoes em lotes dao as mesmas projecoes (XP, streak, DAILY_ACTIVITY, lessons)', async () => {
    const devices = [randomUUID(), randomUUID(), randomUUID()];
    const lessons = ['u01.l01', 'u01.l02', 'u01.l04', 'u01.l03'];
    const rnd = lcg(42);
    const events = Array.from({ length: 24 }, (_, i) => {
      const device = devices[i % 3]!;
      const at = new Date(NOW.getTime() - Math.floor(rnd() * 6 * 24) * HOUR - i * 60_000);
      return lessonEvent(device, lessons[Math.floor(rnd() * lessons.length)]!, at);
    });
    // repeticao de proposito: mesma licao no mesmo instante em aparelhos diferentes
    const byDevice = (d: string) => events.filter((e) => e.deviceId === d);
    const asc = (list: typeof events) =>
      [...list].sort((a, b) => (a.clientTs < b.clientTs ? -1 : 1));

    async function run(plan: (d: string) => object[][], deviceOrder: string[]) {
      const u = user();
      const { memory, service, request } = setup();
      for (const d of deviceOrder) {
        for (const chunk of plan(d)) await service.sync(u, request(d, chunk));
      }
      return projection(memory, u.id);
    }

    const baseline = await run((d) => [asc(byDevice(d))], devices);
    expect(baseline.state.xpTotal).toBeGreaterThan(0);

    const shuffled = await run((d) => [shuffle(byDevice(d), lcg(7))], devices);
    expect(shuffled).toEqual(baseline);

    const reversed = await run((d) => [shuffle(byDevice(d), lcg(9))], [...devices].reverse());
    expect(reversed).toEqual(baseline);

    const chunked = await run((d) => {
      const list = asc(byDevice(d));
      const cut = Math.floor(list.length / 3);
      return [list.slice(0, cut), list.slice(cut, cut * 2), list.slice(cut * 2)];
    }, devices);
    expect(chunked).toEqual(baseline);
  });
});

describe('ProgressService: bordas', () => {
  it('virada de dia em America/Rio_Branco: 04:59Z e 05:00Z caem em dias diferentes', async () => {
    const now = new Date('2026-11-16T12:00:00.000Z');
    const { memory, service, request } = setup(now);
    const u = user();
    const d = randomUUID();
    await service.sync(
      u,
      request(d, [
        lessonEvent(d, 'u01.l01', new Date('2026-11-16T04:59:00.000Z')),
        lessonEvent(d, 'u01.l02', new Date('2026-11-16T05:00:00.000Z')),
      ]),
    );
    const days = [...memory.data().activity.values()].map((r) => [r.date, r.xp]).sort();
    expect(days).toEqual([
      ['2026-11-15', 20],
      ['2026-11-16', 30],
    ]);
    const state = memory.data().states.get(u.id)!;
    expect(state).toMatchObject({ xpTotal: 50, streakCurrent: 2, streakBest: 2 });
  });

  it('reparo retroativo dentro da janela junta duas sequencias e atualiza o melhor streak', async () => {
    const { memory, service, request } = setup();
    const u = user();
    const d = randomUUID();
    const day = (n: number) => new Date(NOW.getTime() - n * 24 * HOUR);
    await service.sync(
      u,
      request(d, [lessonEvent(d, 'u01.l01', day(4)), lessonEvent(d, 'u01.l01', day(3))]),
    );
    await service.sync(
      u,
      request(d, [lessonEvent(d, 'u01.l01', day(1)), lessonEvent(d, 'u01.l01', day(0))]),
    );
    expect(memory.data().states.get(u.id)).toMatchObject({ streakCurrent: 2, streakBest: 2 });
    // aparelho novo preenche o dia 2 (dentro de 7 dias): as duas sequencias viram uma
    const d2 = randomUUID();
    await service.sync(u, request(d2, [lessonEvent(d2, 'u01.l01', day(2))]));
    expect(memory.data().states.get(u.id)).toMatchObject({ streakCurrent: 5, streakBest: 5 });
  });

  it('transacao falha no meio: rollback nao deixa evento nem estado parciais', async () => {
    const { memory, service, request } = setup();
    const u = user();
    const d = randomUUID();
    const original = memory.store.transaction.bind(memory.store);
    let boom = true;
    memory.store.transaction = (fn) =>
      original(async (tx) => {
        const wrapped = {
          ...tx,
          saveState: async () => {
            if (boom) throw new Error('falha simulada');
            return undefined;
          },
        };
        return fn(wrapped as typeof tx);
      });
    await expect(service.sync(u, request(d, [lessonEvent(d, 'u01.l01', NOW)]))).rejects.toThrow(
      'falha simulada',
    );
    expect(memory.eventsOf(u.id)).toHaveLength(0);
    expect(memory.data().activity.size).toBe(0);
    boom = false;
    const ok = await service.sync(u, request(d, [lessonEvent(d, 'u01.l01', NOW)]));
    expect(ok.response.state.xpTotal).toBe(20);
  });

  it('corrida na PK (batchErrors): o insert recusa o id, o servico reconsulta e reclassifica', async () => {
    const { memory, service, request } = setup();
    const a = user();
    const b = user();
    const d = randomUUID();
    const e = lessonEvent(d, 'u01.l01', NOW);
    await service.sync(b, request(d, [e]));
    // a classificacao de `a` enxerga um estado antigo (id livre); so o insert descobre a colisao
    const original = memory.store.transaction.bind(memory.store);
    let stale = true;
    memory.store.transaction = (fn) =>
      original((tx) =>
        fn({
          ...tx,
          findEvents: async (ids) => {
            if (stale) {
              stale = false;
              return new Map();
            }
            return tx.findEvents(ids);
          },
        }),
      );
    const res = await service.sync(a, request(d, [e]));
    expect(res.response.results[0]).toMatchObject({
      status: 'rejected',
      code: 'EVENT_OWNED_BY_OTHER',
    });
    expect(res.response.state.xpTotal).toBe(0);
    expect(memory.eventsOf(a.id)).toHaveLength(0);
  });
});
