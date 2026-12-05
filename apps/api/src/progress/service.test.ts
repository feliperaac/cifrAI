import { randomUUID } from 'node:crypto';
import {
  currentGoal,
  deriveDay,
  deriveLessonProgress,
  goalForDay,
  isPlausibleDuration,
  type AuthUser,
  type SyncRequest,
} from '@cifrai/shared';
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
      code: 'EVENT_ID_CONFLICT',
    });
    expect(res.response.state.xpTotal).toBe(0);
    expect(memory.eventsOf(a.id)).toHaveLength(0);
  });
});

function goalEvent(deviceId: string, goalXp: number, at: Date) {
  seq += 1;
  return {
    eventId: randomUUID(),
    type: 'daily_goal.set',
    schemaVersion: 1,
    payload: { goalXp },
    contentVersion: 'dev',
    deviceId,
    clientSeq: seq,
    clientTs: at.toISOString(),
    clientTz: 'America/Rio_Branco',
  };
}

/** Recalcula tudo relendo o log INTEIRO (o caminho antigo): referencia para provar que as leituras por janela nao mudam o resultado. */
function recomputeFromFullLog(
  memory: ReturnType<typeof createMemoryProgressStore>,
  userId: string,
) {
  const catalog = testCatalog();
  const events = memory.eventsOf(userId);
  const base = (e: (typeof events)[number]) => ({
    effectiveTs: e.effectiveTs.toISOString(),
    deviceId: e.deviceId,
    clientSeq: e.clientSeq,
    serverSeq: memory.data().events.get(e.id)!.serverSeq,
  });
  const lessonRows = events
    .filter((e) => e.type === 'lesson.completed')
    .map((e) => {
      const p = JSON.parse(e.payloadJson) as {
        lessonId: string;
        exercisesTotal: number;
        exercisesCorrect: number;
        durationSeconds: number;
      };
      return { e, p, ...base(e) };
    });
  const goals = events
    .filter((e) => e.type === 'daily_goal.set')
    .map((e) => ({
      ...base(e),
      localDate: e.localDate,
      goalXp: (JSON.parse(e.payloadJson) as { goalXp: number }).goalXp,
    }));
  const dates = [...new Set(lessonRows.map((r) => r.e.localDate))].sort();
  const activity = dates.map((date) => {
    const day = deriveDay(
      lessonRows
        .filter((r) => r.e.localDate === date)
        .map((r) => ({
          ...base(r.e),
          eventId: r.e.id,
          lessonId: r.p.lessonId,
          late: r.e.late,
          durationSeconds: r.p.durationSeconds,
        })),
      (id) => catalog.lessonById(id),
      goalForDay(goals, date),
    );
    return [date, day.xp, day.goalXp, day.goalMet, day.countsForStreak, day.lessonsCompleted];
  });
  const lessons = [...new Set(lessonRows.map((r) => r.p.lessonId))].sort().map((lessonId) => {
    const lesson = catalog.lessonById(lessonId)!;
    const facts = lessonRows
      .filter(
        (r) =>
          r.p.lessonId === lessonId &&
          isPlausibleDuration(r.p.durationSeconds, lesson.exerciseCount, 3),
      )
      .map((r) => ({ ...r.p, effectiveTs: r.effectiveTs }));
    const d = deriveLessonProgress(facts);
    return [lessonId, d?.completions, d?.bestScore, d?.firstCompletedAt, d?.lastCompletedAt];
  });
  return { activity, lessons, goal: goals.length > 0 ? currentGoal(goals) : null };
}

function storedProjection(memory: ReturnType<typeof createMemoryProgressStore>, userId: string) {
  const d = memory.data();
  return {
    activity: [...d.activity]
      .filter(([k]) => k.startsWith(userId))
      .map(([, r]) => [r.date, r.xp, r.goalXp, r.goalMet, r.countsForStreak, r.lessonsCompleted])
      .sort(),
    lessons: [...d.lessons]
      .filter(([k]) => k.startsWith(userId))
      .map(([, r]) => [
        r.lessonId,
        r.completions,
        r.bestScore,
        r.firstCompletedAt?.toISOString(),
        r.lastCompletedAt?.toISOString(),
      ])
      .sort(),
    goal: d.states.get(userId)!.dailyGoalXp,
  };
}

describe('ProgressService: leituras por janela e progresso incremental nao mudam o resultado (F1-22)', () => {
  it('permutacoes e lotes de licoes E metas dao a mesma projecao e ela bate com a releitura do log inteiro', async () => {
    const devices = [randomUUID(), randomUUID()];
    const lessons = ['u01.l01', 'u01.l02', 'u01.l04', 'u01.l03'];
    const rnd = lcg(11);
    const events = Array.from({ length: 30 }, (_, i) => {
      const device = devices[i % 2]!;
      const at = new Date(NOW.getTime() - Math.floor(rnd() * 6 * 24) * HOUR - i * 60_000);
      return i % 5 === 4
        ? goalEvent(device, [10, 20, 30, 50][Math.floor(rnd() * 4)]!, at)
        : lessonEvent(device, lessons[Math.floor(rnd() * lessons.length)]!, at);
    });
    const byDevice = (d: string) => events.filter((e) => e.deviceId === d);

    async function run(plan: (d: string) => object[][], order: string[]) {
      const u = user();
      const { memory, service, request } = setup();
      for (const d of order) for (const chunk of plan(d)) await service.sync(u, request(d, chunk));
      return { memory, id: u.id };
    }
    const asc = (list: typeof events) =>
      [...list].sort((a, b) => (a.clientTs < b.clientTs ? -1 : 1));

    const base = await run((d) => [asc(byDevice(d))], devices);
    const baseline = storedProjection(base.memory, base.id);
    expect(baseline.activity.length).toBeGreaterThan(2);
    expect(baseline).toEqual({
      ...recomputeFromFullLog(base.memory, base.id),
      goal: baseline.goal,
    });
    expect(baseline.goal).toBe(recomputeFromFullLog(base.memory, base.id).goal);

    for (const [plan, order] of [
      [(d: string) => [shuffle(byDevice(d), lcg(5))], devices],
      [(d: string) => [shuffle(byDevice(d), lcg(6))], [...devices].reverse()],
      [
        (d: string) => {
          // fatias em ordem cronologica (o piso por aparelho impede voltar atras entre lotes)
          const l = asc(byDevice(d));
          return [shuffle(l.slice(0, 4), lcg(8)), l.slice(4, 5), shuffle(l.slice(5), lcg(3))];
        },
        devices,
      ],
    ] as const) {
      const variant = await run(plan, [...order]);
      const got = storedProjection(variant.memory, variant.id);
      expect(got).toEqual(baseline);
      expect(got).toEqual({
        ...recomputeFromFullLog(variant.memory, variant.id),
        goal: got.goal,
      });
    }
  });

  it('meta anterior a janela do lote vale como linha de base (ultima meta antes do dia afetado)', async () => {
    const { memory, service, request } = setup();
    const u = user();
    const d1 = randomUUID();
    const d2 = randomUUID();
    const ago = (days: number) => new Date(NOW.getTime() - days * 24 * HOUR);
    await service.sync(u, request(d1, [goalEvent(d1, 50, ago(4)), goalEvent(d1, 10, ago(3))]));
    // o lote so afeta o dia -1: as metas dos dias -4 e -3 ficam fora da janela e entram como linha de base
    await service.sync(u, request(d1, [lessonEvent(d1, 'u01.l01', ago(1))]));
    const day = (n: number) =>
      [...memory.data().activity.values()].find(
        (r) => r.date === ago(n).toISOString().slice(0, 10),
      )!;
    expect(day(1).goalXp).toBe(10);
    // meta fora de ordem chega depois por outro aparelho e passa a valer a partir do seu dia
    await service.sync(u, request(d2, [goalEvent(d2, 30, ago(2))]));
    expect(day(1).goalXp).toBe(30);
    expect(memory.data().states.get(u.id)!.dailyGoalXp).toBe(30);
    expect(storedProjection(memory, u.id)).toEqual({
      ...recomputeFromFullLog(memory, u.id),
      goal: 30,
    });
  });

  it('o custo das leituras do sync nao cresce com o historico', async () => {
    const DAY = 24 * HOUR;
    const measure = async (historyDays: number) => {
      const memory = createMemoryProgressStore();
      let now = new Date(NOW.getTime() - historyDays * DAY);
      const service = new ProgressService({
        store: memory.store,
        catalog: testCatalog(),
        now: () => now,
      });
      const u = user();
      const d = randomUUID();
      for (let day = 0; day < historyDays; day++) {
        await service.sync(u, {
          deviceId: d,
          sentAt: now.toISOString(),
          events: [
            lessonEvent(d, 'u01.l01', now),
            goalEvent(d, day % 2 === 0 ? 10 : 30, now),
          ] as SyncRequest['events'],
        });
        now = new Date(now.getTime() + DAY);
      }
      memory.reads.lessonEventsForDays = 0;
      memory.reads.goalEvents = 0;
      await service.sync(u, {
        deviceId: d,
        sentAt: now.toISOString(),
        events: [lessonEvent(d, 'u01.l02', now)] as SyncRequest['events'],
      });
      return { ...memory.reads };
    };
    const shallow = await measure(3);
    const deep = await measure(60);
    expect(deep).toEqual(shallow);
    // um dia afetado: so os eventos de hoje e a ultima meta anterior
    expect(deep.lessonEventsForDays).toBe(1);
    expect(deep.goalEvents).toBeLessThanOrEqual(2);
  });
});

describe('ProgressService: novos tipos e limites (F1-22)', () => {
  it('exercise.answered, review.graded e practice.self_reported ficam no log e nao tocam em XP, streak, meta nem licoes', async () => {
    const { memory, service, request } = setup();
    const u = user();
    const d = randomUUID();
    const mk = (type: string, payload: object) => ({
      eventId: randomUUID(),
      type,
      schemaVersion: 1,
      payload,
      contentVersion: 'dev',
      deviceId: d,
      clientSeq: (seq += 1),
      clientTs: NOW.toISOString(),
      clientTz: 'America/Rio_Branco',
    });
    const res = await service.sync(
      u,
      request(d, [
        mk('exercise.answered', { exerciseId: 'u01.l02.e03', correct: false, responseMs: 900 }),
        mk('review.graded', { cardId: 'chord.g7', grade: 0 }),
        mk('practice.self_reported', { durationSeconds: 3600 }),
      ]),
    );
    expect(res.response.results.map((r) => r.status)).toEqual(['accepted', 'accepted', 'accepted']);
    expect(res.response.state).toMatchObject({
      xpTotal: 0,
      todayXp: 0,
      streak: { current: 0, best: 0, lastDate: null },
    });
    expect(memory.data().activity.size).toBe(0);
    expect(memory.data().lessons.size).toBe(0);
    expect(
      memory
        .eventsOf(u.id)
        .map((e) => e.subjectKey)
        .sort(),
    ).toEqual(['chord.g7', 'practice', 'u01.l02']);
  });

  it('EVENT_ID_CONFLICT e o mesmo para id de outro usuario; so as estatisticas do servidor distinguem', async () => {
    const { service, request } = setup();
    const a = user();
    const b = user();
    const d = randomUUID();
    const e = lessonEvent(d, 'u01.l01', NOW);
    await service.sync(a, request(d, [e]));
    const changed = await service.sync(
      a,
      request(d, [{ ...e, payload: { ...e.payload, durationSeconds: 7 } }]),
    );
    const stolen = await service.sync(b, request(d, [e]));
    expect(stolen.response.results[0]).toEqual(changed.response.results[0]);
    expect(stolen.stats.eventIdOwnedByOther).toBe(1);
    expect(changed.stats.eventIdOwnedByOther).toBe(0);
    expect(JSON.stringify(stolen.stats)).not.toContain(e.eventId);
  });

  it('cota diaria por dia UTC (RECEIVED_AT): conta so o que foi gravado hoje', async () => {
    const memory = createMemoryProgressStore();
    let now = new Date('2026-11-15T23:00:00.000Z');
    const service = new ProgressService({
      store: memory.store,
      catalog: testCatalog(),
      limits: { dailyEventQuota: 3 },
      now: () => now,
    });
    const u = user();
    const d = randomUUID();
    const send = (n: number) =>
      service.sync(u, {
        deviceId: d,
        sentAt: now.toISOString(),
        events: Array.from({ length: n }, () =>
          lessonEvent(d, 'u01.l04', now),
        ) as SyncRequest['events'],
      });
    expect((await send(2)).stats.accepted).toBe(2);
    const over = await send(3);
    expect([over.stats.accepted, over.stats.codes.DAILY_QUOTA_EXCEEDED]).toEqual([1, 2]);
    now = new Date('2026-11-16T00:00:01.000Z'); // virou o dia UTC
    expect((await send(3)).stats.accepted).toBe(3);
  });
});

describe('ProgressService: revisao espacada SM-2 (F1-10)', () => {
  const reviewEvent = (
    deviceId: string,
    cardId: string,
    grade: number,
    at: Date,
    clientSeq: number,
  ) => ({
    eventId: randomUUID(),
    type: 'review.graded',
    schemaVersion: 1,
    payload: { cardId, grade },
    contentVersion: 'dev',
    deviceId,
    clientSeq,
    clientTs: at.toISOString(),
    clientTz: 'America/Rio_Branco',
  });
  const cardsOf = (memory: ReturnType<typeof createMemoryProgressStore>, userId: string) =>
    [...memory.data().cards]
      .filter(([k]) => k.startsWith(userId))
      .map(([k, v]) => [k.split('|')[1], v])
      .sort();

  it('permutacoes e lotes de eventos de varios cartoes dao a mesma projecao REVIEW_CARDS', async () => {
    const rnd = lcg(7);
    const cardIds = ['chord.em', 'chord.am', 'chord.g7'];
    // Um aparelho por evento: o piso de tempo por aparelho (ADR item 3.2) nao deve interferir na ordem.
    const events = Array.from({ length: 21 }, (_, i) =>
      reviewEvent(
        randomUUID(),
        cardIds[i % 3]!,
        Math.floor(rnd() * 6),
        new Date(NOW.getTime() - (i + 1) * 3 * HOUR),
        i + 1,
      ),
    );
    const run = async (batches: (typeof events)[]) => {
      const { memory, service, request } = setup();
      const u = user('11111111-1111-4111-8111-111111111111');
      for (const batch of batches) {
        const byDevice = new Map<string, typeof events>();
        for (const e of batch) byDevice.set(e.deviceId, [...(byDevice.get(e.deviceId) ?? []), e]);
        for (const [deviceId, list] of byDevice) {
          const res = await service.sync(u, request(deviceId, list));
          expect(res.response.results.every((r) => r.status === 'accepted')).toBe(true);
        }
      }
      return cardsOf(memory, u.id);
    };
    // referencia: cada aparelho manda tudo de uma vez, em ordem canonica
    const reference = await run([events]);
    expect(reference).toHaveLength(3);
    for (let seed = 1; seed <= 25; seed++) {
      const r = lcg(seed);
      const shuffled = shuffle(events, r);
      const batches: (typeof events)[] = [];
      for (let i = 0; i < shuffled.length;) {
        const size = 1 + Math.floor(r() * 5);
        batches.push(shuffled.slice(i, i + size));
        i += size;
      }
      expect(await run(batches)).toEqual(reference);
    }
  });

  it('evento fora de ordem faz replay so do cartao afetado; em ordem soma sem reler o log', async () => {
    const { memory, service, request } = setup();
    const u = user();
    const d = randomUUID();
    const d2 = randomUUID();
    // historico grande de OUTROS cartoes e do mesmo
    await service.sync(
      u,
      request(d, [
        reviewEvent(d, 'chord.am', 5, new Date(NOW.getTime() - 5 * HOUR), 1),
        reviewEvent(d, 'chord.c', 5, new Date(NOW.getTime() - 4 * HOUR), 2),
        reviewEvent(d, 'chord.em', 5, new Date(NOW.getTime() - 3 * HOUR), 3),
      ]),
    );
    const base = memory.reads.reviewEvents;
    // em ordem (posterior): caminho rapido, nenhuma leitura do log de revisao
    await service.sync(
      u,
      request(d, [reviewEvent(d, 'chord.em', 4, new Date(NOW.getTime() - 2 * HOUR), 4)]),
    );
    expect(memory.reads.reviewEvents).toBe(base);
    // fora de ordem (anterior ao ultimo) de outro aparelho: replay SO de chord.em (2 notas + a nova)
    await service.sync(
      u,
      request(d2, [reviewEvent(d2, 'chord.em', 1, new Date(NOW.getTime() - 4 * HOUR), 1)]),
    );
    expect(memory.reads.reviewEvents - base).toBe(3);
    const cards = new Map(
      cardsOf(memory, u.id) as [string, { repetitions: number; lastReviewedAt: Date }][],
    );
    // ordem canonica de chord.em: 1 (erro), 5, 4 -> rep 0 -> 1 -> 2
    expect(cards.get('chord.em')).toMatchObject({ repetitions: 2, intervalDays: 6 });
    expect(cards.get('chord.am')).toMatchObject({ repetitions: 1 });
  });

  it('evento LATE conta; reenvio e idempotente; cartao desconhecido nao projeta nada', async () => {
    const { memory, service, request } = setup();
    const u = user();
    const d = randomUUID();
    const late = reviewEvent(d, 'chord.d', 5, new Date(NOW.getTime() - 3 * HOUR), 1);
    const ok = await service.sync(u, request(d, [late]));
    expect(ok.response.results[0]?.status).toBe('accepted');
    const again = await service.sync(u, request(d, [late]));
    expect(again.response.results[0]?.status).toBe('duplicate');
    expect(cardsOf(memory, u.id)).toHaveLength(1);
    const bad = await service.sync(
      u,
      request(d, [reviewEvent(d, 'chord.zz', 5, new Date(NOW.getTime() - HOUR), 2)]),
    );
    expect(bad.response.results[0]).toMatchObject({
      status: 'rejected',
      code: 'UNKNOWN_CONTENT_REF',
    });
    expect(cardsOf(memory, u.id)).toHaveLength(1);
  });

  it('reviewDueCount no sync conta so os vencidos do proprio usuario', async () => {
    const { service, request } = setup();
    const a = user();
    const b = user();
    const d = randomUUID();
    const e = randomUUID();
    // nota 5 ha 2 dias: vencido (devido em 1 dia)
    const res = await service.sync(
      a,
      request(d, [reviewEvent(d, 'chord.e', 5, new Date(NOW.getTime() - 48 * HOUR), 1)]),
    );
    expect(res.response.state.reviewDueCount).toBe(1);
    const other = await service.sync(
      b,
      request(e, [reviewEvent(e, 'chord.e', 5, new Date(NOW.getTime() - HOUR), 1)]),
    );
    expect(other.response.state.reviewDueCount).toBe(0);
    const list = await service.reviewDue(a, { limit: 20 });
    expect(list).toMatchObject({ dueCount: 1 });
    expect(list.cards.map((c) => c.cardId)).toEqual(['chord.e']);
  });
});
