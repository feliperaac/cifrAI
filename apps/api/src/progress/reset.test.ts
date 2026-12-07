import { randomUUID } from 'node:crypto';
import type { AuthUser, SyncRequest } from '@cifrai/shared';
import { describe, expect, it } from 'vitest';
import { createMemoryProgressStore } from '../test-support/memory-progress-store.js';
import { testCatalog } from '../test-support/test-catalog.js';
import { ProgressService } from './service.js';

// ADR-0007: reset de progresso, PROGRESS_RESET, eventos orfaos e rebuild por replay (F1-26.3).
// O store em memoria espelha as funcoes bo_* (simulateReset/simulateUndo) e sync_*; a mesma propriedade roda contra o
// PostgreSQL real em routes/progress-reset.integration.test.ts.

const NOW = new Date('2026-11-15T15:00:00.000Z');
const HOUR = 3_600_000;
const TZ = 'America/Rio_Branco';
const user = (id = randomUUID()): AuthUser => ({
  id,
  email: 'x@example.invalid',
  displayName: null,
  timezone: TZ,
  locale: 'pt-BR',
  leftHanded: false,
  createdAt: '2026-09-01T00:00:00.000Z',
});

let seq = 0;
const base = (deviceId: string, at: Date) => ({
  eventId: randomUUID(),
  schemaVersion: 1,
  contentVersion: 'dev',
  deviceId,
  clientSeq: (seq += 1),
  clientTs: at.toISOString(),
  clientTz: TZ,
});
const lessonEvent = (deviceId: string, lessonId: string, at: Date) => ({
  ...base(deviceId, at),
  type: 'lesson.completed',
  payload: { lessonId, exercisesTotal: 5, exercisesCorrect: 4, durationSeconds: 100 },
});
const goalEvent = (deviceId: string, goalXp: number, at: Date) => ({
  ...base(deviceId, at),
  type: 'daily_goal.set',
  payload: { goalXp },
});
const reviewEvent = (deviceId: string, cardId: string, grade: number, at: Date) => ({
  ...base(deviceId, at),
  type: 'review.graded',
  payload: { cardId, grade },
});

const lcg = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const shuffle = <T>(items: T[], rnd: () => number): T[] => {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
};

function setup() {
  const memory = createMemoryProgressStore();
  const service = new ProgressService({
    store: memory.store,
    catalog: testCatalog(),
    now: () => NOW,
  });
  const request = (deviceId: string, events: object[], progressEpoch?: number): SyncRequest => ({
    deviceId,
    sentAt: NOW.toISOString(),
    ...(progressEpoch === undefined ? {} : { progressEpoch }),
    events: events as SyncRequest['events'],
  });
  return { memory, service, request };
}

/** Tudo que o ADR chama de projecao, menos o que o reset/desfazer muda de proposito (versao e epoca). */
function projection(memory: ReturnType<typeof createMemoryProgressStore>, userId: string) {
  const d = memory.data();
  const state: Record<string, unknown> = { ...d.states.get(userId)! };
  delete state.stateVersion;
  delete state.progressEpoch;
  const own = <T>(m: Map<string, T>) =>
    [...m].filter(([k]) => k.startsWith(userId)).sort(([a], [b]) => (a < b ? -1 : 1));
  return { state, activity: own(d.activity), lessons: own(d.lessons), cards: own(d.cards) };
}

describe('rebuildUserProjections: limpar e desfazer devolve o estado identico (propriedade, ADR-0007)', () => {
  const lessons = ['u01.l01', 'u01.l02', 'u01.l04', 'u01.l03'];
  const cards = ['chord.em', 'chord.am', 'chord.g7'];

  function scenario(seed: number) {
    const rnd = lcg(seed);
    const devices = [randomUUID(), randomUUID(), randomUUID()];
    const n = 12 + Math.floor(rnd() * 30);
    const events = Array.from({ length: n }, (_, i) => {
      const device = devices[Math.floor(rnd() * devices.length)]!;
      const at = new Date(NOW.getTime() - Math.floor(rnd() * 12 * 24) * HOUR - (i + 1) * 60_000);
      const kind = rnd();
      if (kind < 0.15) return goalEvent(device, [10, 20, 30, 50][Math.floor(rnd() * 4)]!, at);
      if (kind < 0.4)
        return reviewEvent(device, cards[Math.floor(rnd() * 3)]!, Math.floor(rnd() * 6), at);
      return lessonEvent(device, lessons[Math.floor(rnd() * lessons.length)]!, at);
    });
    return { rnd, devices, events };
  }

  const syncInBatches = async (
    ctx: ReturnType<typeof setup>,
    u: AuthUser,
    events: ReturnType<typeof scenario>['events'],
    rnd: () => number,
  ) => {
    const shuffled = shuffle(events, rnd);
    for (let i = 0; i < shuffled.length;) {
      const size = 1 + Math.floor(rnd() * 6);
      const byDevice = new Map<string, typeof events>();
      for (const e of shuffled.slice(i, i + size)) {
        byDevice.set(e.deviceId, [...(byDevice.get(e.deviceId) ?? []), e]);
      }
      for (const [deviceId, list] of byDevice)
        await ctx.service.sync(u, ctx.request(deviceId, list));
      i += size;
    }
  };

  it('para 40 cenarios aleatorios: reset zera tudo e o desfazer + rebuild reproduz as projecoes do sync incremental', async () => {
    for (let seed = 1; seed <= 40; seed++) {
      const { rnd, events } = scenario(seed);
      const ctx = setup();
      const u = user();
      await syncInBatches(ctx, u, events, rnd);
      const before = projection(ctx.memory, u.id);
      expect(before.activity.length).toBeGreaterThan(0);

      ctx.memory.simulateReset(u.id, NOW);
      const cleared = projection(ctx.memory, u.id);
      expect(cleared.state).toMatchObject({ xpTotal: 0, streakCurrent: 0, streakBest: 0 });
      expect(cleared.activity).toEqual([]);
      expect(cleared.lessons).toEqual([]);
      expect(cleared.cards).toEqual([]);
      const resetVersion = ctx.memory.data().states.get(u.id)!.stateVersion;

      ctx.memory.simulateUndo(u.id);
      expect(ctx.memory.data().rebuildPending.has(u.id)).toBe(true);
      // Leitura (GET /v1/progress) reconstroi sob lock e limpa o flag.
      await ctx.service.getProgress(u, { days: 30 });
      expect(ctx.memory.data().rebuildPending.has(u.id)).toBe(false);
      expect(projection(ctx.memory, u.id), `seed ${seed}`).toEqual(before);
      expect(ctx.memory.data().states.get(u.id)!.stateVersion).toBeGreaterThan(resetVersion);
      expect(ctx.memory.data().states.get(u.id)!.progressEpoch).toBe(2);
    }
  });

  it('o rebuild pelo caminho do sync (evento novo depois do desfazer) bate com o sync incremental sem reset', async () => {
    for (let seed = 100; seed < 115; seed++) {
      const { events, devices } = scenario(seed);
      const fresh = lessonEvent(devices[0]!, 'u01.l02', new Date(NOW.getTime() - 5 * 60_000));

      // Mesmo usuario e mesma ordem de lotes nos dois lados: o piso de tempo por aparelho depende da ordem de chegada.
      const id = randomUUID();
      const control = setup();
      const cu = user(id);
      await syncInBatches(control, cu, events, lcg(seed));
      await control.service.sync(cu, control.request(devices[0]!, [fresh]));

      const ctx = setup();
      const u = user(id);
      await syncInBatches(ctx, u, events, lcg(seed));
      ctx.memory.simulateReset(u.id, NOW);
      ctx.memory.simulateUndo(u.id);
      const res = await ctx.service.sync(u, ctx.request(devices[0]!, [fresh]));
      expect(res.response.results[0]!.status).toBe('accepted');
      expect(ctx.memory.data().rebuildPending.has(u.id)).toBe(false);
      expect(res.response.state.progressEpoch).toBe(2);
      expect(projection(ctx.memory, u.id), `seed ${seed}`).toEqual(
        projection(control.memory, cu.id),
      );
    }
  });

  it('log vazio: o rebuild zera as projecoes e limpa o flag, sem erro', async () => {
    const ctx = setup();
    const u = user();
    await ctx.service.sync(
      u,
      ctx.request(randomUUID(), [lessonEvent(randomUUID(), 'nope.l01', NOW)]),
    );
    ctx.memory.simulateReset(u.id, NOW);
    ctx.memory.simulateUndo(u.id);
    const progress = await ctx.service.getProgress(u, { days: 30 });
    expect(progress.state.xpTotal).toBe(0);
    expect(ctx.memory.data().rebuildPending.has(u.id)).toBe(false);
  });
});

describe('POST /v1/sync depois de um reset: PROGRESS_RESET e eventos orfaos (ADR-0007)', () => {
  const device = randomUUID();

  /** Conta com historico de 3 licoes ate `NOW - 5h`; reset em `NOW - 2h` (epoca 1). */
  async function afterReset() {
    const ctx = setup();
    const u = user();
    const history = [
      lessonEvent(device, 'u01.l01', new Date(NOW.getTime() - 9 * HOUR)),
      lessonEvent(device, 'u01.l02', new Date(NOW.getTime() - 7 * HOUR)),
      lessonEvent(device, 'u01.l01', new Date(NOW.getTime() - 5 * HOUR)),
    ];
    await ctx.service.sync(u, ctx.request(device, history));
    expect(ctx.memory.data().states.get(u.id)!.xpTotal).toBeGreaterThan(0);
    ctx.memory.simulateReset(u.id, new Date(NOW.getTime() - 2 * HOUR));
    return { ...ctx, u, history };
  }

  it('cliente com epoca antiga: tudo recusado com PROGRESS_RESET, nada se perde (vira orfao) e o servidor devolve a epoca atual', async () => {
    const { memory, service, request, u } = await afterReset();
    const offline = [
      lessonEvent(device, 'u01.l01', new Date(NOW.getTime() - 1 * HOUR)),
      goalEvent(device, 30, new Date(NOW.getTime() - 30 * 60_000)),
    ];
    const out = await service.sync(u, request(device, offline, 0));
    expect(out.response.results.map((r) => [r.status, r.code])).toEqual([
      ['rejected', 'PROGRESS_RESET'],
      ['rejected', 'PROGRESS_RESET'],
    ]);
    expect(out.response.state.progressEpoch).toBe(1);
    expect(out.response.state.xpTotal).toBe(0);
    expect(out.stats.orphaned).toBe(2);
    expect(out.stats.codes).toEqual({ PROGRESS_RESET: 2 });
    // nada foi para o log nem para as projecoes; tudo esta no arquivo, como orfao e sem server_seq
    expect(memory.eventsOf(u.id)).toHaveLength(0);
    expect(
      memory
        .orphansOf(u.id)
        .map((o) => o.id)
        .sort(),
    ).toEqual(offline.map((e) => e.eventId).sort());
    expect(projection(memory, u.id).activity).toEqual([]);

    // reenvio do mesmo lote: continua PROGRESS_RESET e nao duplica o arquivo
    const again = await service.sync(u, request(device, offline, 0));
    expect(again.response.results.every((r) => r.code === 'PROGRESS_RESET')).toBe(true);
    expect(again.stats.orphaned).toBe(0);
    expect(memory.orphansOf(u.id)).toHaveLength(2);
  });

  it('cliente antigo (sem progressEpoch): evento anterior ao reset vira orfao; evento posterior entra normalmente', async () => {
    const { memory, service, request, u } = await afterReset();
    const old = lessonEvent(device, 'u01.l02', new Date(NOW.getTime() - 3 * HOUR));
    const fresh = lessonEvent(device, 'u01.l02', new Date(NOW.getTime() - 1 * HOUR));
    const out = await service.sync(u, request(device, [old, fresh]));
    expect(out.response.results.map((r) => [r.status, r.code])).toEqual([
      ['rejected', 'PROGRESS_RESET'],
      ['accepted', undefined],
    ]);
    expect(memory.orphansOf(u.id).map((o) => o.id)).toEqual([old.eventId]);
    expect(memory.eventsOf(u.id).map((e) => e.id)).toEqual([fresh.eventId]);
    expect(out.response.state.xpTotal).toBe(30);
  });

  it('epoca atual: evento posterior ao reset e aceito; id arquivado pelo reset volta PROGRESS_RESET sem virar orfao', async () => {
    const { memory, service, request, u, history } = await afterReset();
    const fresh = lessonEvent(device, 'u01.l01', new Date(NOW.getTime() - 1 * HOUR));
    const out = await service.sync(u, request(device, [fresh, history[0]!], 1));
    expect(out.response.results.map((r) => [r.status, r.code])).toEqual([
      ['accepted', undefined],
      ['rejected', 'PROGRESS_RESET'],
    ]);
    expect(out.stats.orphaned).toBe(0);
    expect(memory.orphansOf(u.id)).toHaveLength(0);
    expect(out.response.state.xpTotal).toBe(20);
    expect(out.response.state.progressEpoch).toBe(1);
  });

  it('sem reset ativo (nunca houve, ou foi desfeito) a epoca antiga nao recusa nada', async () => {
    const plain = setup();
    const u1 = user();
    const first = await plain.service.sync(
      u1,
      plain.request(device, [lessonEvent(device, 'u01.l01', new Date(NOW.getTime() - HOUR))], 0),
    );
    expect(first.response.results[0]!.status).toBe('accepted');

    const { memory, service, request, u } = await afterReset();
    memory.simulateUndo(u.id);
    const e = lessonEvent(device, 'u01.l02', new Date(NOW.getTime() - HOUR));
    const out = await service.sync(u, request(device, [e], 1));
    expect(out.response.results[0]!.status).toBe('accepted');
    expect(out.response.state.progressEpoch).toBe(2);
    expect(memory.data().rebuildPending.has(u.id)).toBe(false);
  });

  it('GET /v1/progress traz progressEpoch', async () => {
    const { service, u } = await afterReset();
    expect((await service.getProgress(u, { days: 7 })).state.progressEpoch).toBe(1);
    expect(await service.progressEpoch(u.id)).toBe(1);
  });
});
