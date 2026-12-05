import { compareCanonical } from '@cifrai/shared';
import type {
  DailyActivityRow,
  DeviceRow,
  ExistingEvent,
  LessonProgressRow,
  NewEventRow,
  ProgressSnapshot,
  ProgressStateRow,
  ProgressStore,
  ProgressTx,
  ReviewCardRow,
  StoredGoalEvent,
  StoredLessonEvent,
  StoredReviewEvent,
} from '../progress/types.js';

interface MemEvent extends NewEventRow {
  serverSeq: number;
}

interface Data {
  states: Map<string, ProgressStateRow>;
  events: Map<string, MemEvent>;
  devices: Map<string, DeviceRow>;
  claims: Map<string, { userId: string; count: number; claimedAt: Date }>;
  activity: Map<string, DailyActivityRow>;
  lessons: Map<string, LessonProgressRow>;
  cards: Map<string, ReviewCardRow>;
  seq: number;
}

const clone = (d: Data): Data => ({
  states: new Map([...d.states].map(([k, v]) => [k, { ...v }])),
  events: new Map(d.events),
  devices: new Map([...d.devices].map(([k, v]) => [k, { ...v }])),
  claims: new Map([...d.claims].map(([k, v]) => [k, { ...v }])),
  activity: new Map([...d.activity].map(([k, v]) => [k, { ...v }])),
  lessons: new Map([...d.lessons].map(([k, v]) => [k, { ...v }])),
  cards: new Map([...d.cards].map(([k, v]) => [k, { ...v }])),
  seq: d.seq,
});

/** Fake em memoria do ProgressStore: mesma semantica do PostgreSQL (transacao serializada, rollback). */
export function createMemoryProgressStore() {
  let data: Data = {
    states: new Map(),
    events: new Map(),
    devices: new Map(),
    claims: new Map(),
    activity: new Map(),
    lessons: new Map(),
    cards: new Map(),
    seq: 0,
  };
  let chain: Promise<unknown> = Promise.resolve();
  /** Linhas de log devolvidas pelas leituras do sync: prova que o custo nao cresce com o historico. */
  const reads = { lessonEventsForDays: 0, goalEvents: 0, reviewEvents: 0 };

  const toLesson = (e: MemEvent): StoredLessonEvent => {
    const p = JSON.parse(e.payloadJson) as {
      lessonId: string;
      exercisesTotal: number;
      exercisesCorrect: number;
      durationSeconds: number;
    };
    return {
      eventId: e.id,
      lessonId: p.lessonId,
      late: e.late,
      durationSeconds: p.durationSeconds,
      effectiveTs: e.effectiveTs.toISOString(),
      deviceId: e.deviceId,
      clientSeq: e.clientSeq,
      serverSeq: e.serverSeq,
      localDate: e.localDate,
      exercisesTotal: p.exercisesTotal,
      exercisesCorrect: p.exercisesCorrect,
    };
  };

  const tx = (d: Data): ProgressTx => ({
    async lockState(userId, defaultGoalXp) {
      let s = d.states.get(userId);
      if (!s) {
        s = {
          xpTotal: 0,
          streakCurrent: 0,
          streakBest: 0,
          streakLastDate: null,
          dailyGoalXp: defaultGoalXp,
          rulesVersion: 1,
          stateVersion: 0,
        };
        d.states.set(userId, s);
      }
      return { ...s };
    },
    async findEvents(ids) {
      const out = new Map<string, ExistingEvent>();
      for (const id of ids) {
        const e = d.events.get(id);
        if (e) out.set(id, { userId: e.userId, payloadHash: e.payloadHash });
      }
      return out;
    },
    async findDevice(userId, deviceId) {
      return d.devices.get(`${userId}|${deviceId}`) ?? null;
    },
    async findGuestClaim(guestId) {
      const c = d.claims.get(guestId);
      return c ? { userId: c.userId, claimedAt: c.claimedAt } : null;
    },
    async countGuestClaims(userId) {
      return [...d.claims.values()].filter((c) => c.userId === userId).length;
    },
    async countEventsReceivedSince(userId, since) {
      return [...d.events.values()].filter(
        (e) => e.userId === userId && e.receivedAt.getTime() >= since.getTime(),
      ).length;
    },
    async insertGuestClaim(guestId, userId, now) {
      if (d.claims.has(guestId)) return false;
      d.claims.set(guestId, { userId, count: 0, claimedAt: now });
      return true;
    },
    async addGuestClaimCount(guestId, count) {
      const c = d.claims.get(guestId);
      if (c) c.count += count;
    },
    async insertEvents(rows: NewEventRow[]) {
      const duplicateIndexes: number[] = [];
      rows.forEach((row, i) => {
        if (d.events.has(row.id)) return void duplicateIndexes.push(i);
        d.seq += 1;
        d.events.set(row.id, { ...row, serverSeq: d.seq });
      });
      return { duplicateIndexes };
    },
    async lessonEventsForDays(userId, dates) {
      const found = [...d.events.values()].filter(
        (e) => e.userId === userId && e.type === 'lesson.completed' && dates.includes(e.localDate),
      );
      reads.lessonEventsForDays += found.length;
      return found.map(toLesson);
    },
    async lessonProgress(userId, lessonIds) {
      return lessonIds.flatMap((id) => {
        const r = d.lessons.get(`${userId}|${id}`);
        return r ? [{ ...r }] : [];
      });
    },
    async goalEvents(userId, fromDate): Promise<StoredGoalEvent[]> {
      const all = [...d.events.values()]
        .filter((e) => e.userId === userId && e.type === 'daily_goal.set')
        .map((e) => ({
          effectiveTs: e.effectiveTs.toISOString(),
          deviceId: e.deviceId,
          clientSeq: e.clientSeq,
          serverSeq: e.serverSeq,
          localDate: e.localDate,
          goalXp: (JSON.parse(e.payloadJson) as { goalXp: number }).goalXp,
        }));
      const inWindow = all.filter((e) => e.localDate >= fromDate);
      const before = all.filter((e) => e.localDate < fromDate).sort(compareCanonical);
      const baseline = before.length > 0 ? [before[before.length - 1]!] : [];
      reads.goalEvents += inWindow.length + baseline.length;
      return [...baseline, ...inWindow];
    },
    async reviewCards(userId, cardIds) {
      return cardIds.flatMap((id) => {
        const r = d.cards.get(`${userId}|${id}`);
        return r ? [{ ...r }] : [];
      });
    },
    async reviewEventsForCards(userId, cardIds): Promise<StoredReviewEvent[]> {
      const found = [...d.events.values()].filter(
        (e) => e.userId === userId && e.type === 'review.graded' && cardIds.includes(e.subjectKey),
      );
      reads.reviewEvents += found.length;
      return found.map((e) => ({
        cardId: e.subjectKey,
        grade: (JSON.parse(e.payloadJson) as { grade: number }).grade,
        effectiveTs: e.effectiveTs.toISOString(),
        deviceId: e.deviceId,
        clientSeq: e.clientSeq,
        serverSeq: e.serverSeq,
      }));
    },
    async upsertReviewCards(userId, rows) {
      for (const r of rows) d.cards.set(`${userId}|${r.cardId}`, { ...r });
    },
    async dailyActivity(userId, dates) {
      return dates.flatMap((date) => {
        const r = d.activity.get(`${userId}|${date}`);
        return r ? [{ ...r }] : [];
      });
    },
    async dailyActivitySince(userId, from) {
      return [...d.activity]
        .filter(([k, r]) => k.startsWith(`${userId}|`) && r.date >= from)
        .map(([, r]) => ({ ...r }));
    },
    async upsertDailyActivity(userId, rows) {
      for (const r of rows) d.activity.set(`${userId}|${r.date}`, { ...r });
    },
    async streakDays(userId) {
      return [...d.activity]
        .filter(([k, r]) => k.startsWith(`${userId}|`) && r.countsForStreak)
        .map(([, r]) => r.date)
        .sort();
    },
    async upsertLessonProgress(userId, rows: LessonProgressRow[]) {
      for (const r of rows) d.lessons.set(`${userId}|${r.lessonId}`, { ...r });
    },
    async upsertDevice(userId, deviceId, lastEffectiveTs, lastClientSeq) {
      d.devices.set(`${userId}|${deviceId}`, { lastEffectiveTs, lastClientSeq });
    },
    async saveState(userId, state) {
      d.states.set(userId, { ...state });
    },
    async reviewDueCount(userId, now) {
      return [...d.cards].filter(
        ([k, c]) => k.startsWith(`${userId}|`) && c.dueAt.getTime() <= now.getTime(),
      ).length;
    },
  });

  const store: ProgressStore = {
    transaction(fn) {
      const run = chain.then(async () => {
        const work = clone(data);
        const result = await fn(tx(work));
        data = work;
        return result;
      });
      chain = run.catch(() => undefined);
      return run;
    },
    async snapshot(userId, historyFrom, now): Promise<ProgressSnapshot> {
      const t = tx(data);
      return {
        state: data.states.get(userId) ?? null,
        lessons: [...data.lessons].filter(([k]) => k.startsWith(`${userId}|`)).map(([, v]) => v),
        history: (await t.dailyActivitySince(userId, historyFrom)).sort((a, b) =>
          a.date < b.date ? -1 : 1,
        ),
        reviewCards: [...data.cards]
          .filter(([k]) => k.startsWith(`${userId}|`))
          .map(([, v]) => v)
          .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime()),
        reviewDueCount: await t.reviewDueCount(userId, now),
      };
    },
    async dueCards(userId, now, limit) {
      const due = [...data.cards]
        .filter(([k, c]) => k.startsWith(`${userId}|`) && c.dueAt.getTime() <= now.getTime())
        .map(([, c]) => c)
        .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || (a.cardId < b.cardId ? -1 : 1));
      return { cards: due.slice(0, limit).map((c) => ({ ...c })), dueCount: due.length };
    },
  };

  return {
    store,
    data: () => data,
    reads,
    /** Eventos de um usuario, para asserts. */
    eventsOf: (userId: string) => [...data.events.values()].filter((e) => e.userId === userId),
  };
}
