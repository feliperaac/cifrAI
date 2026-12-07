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
  ReplayEvent,
  ResetState,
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
  /** Espelho de progress_events_archive: `orphan` = recusado por PROGRESS_RESET (sem server_seq). */
  archive: Map<string, MemEvent & { resetId: number; orphan: boolean }>;
  resets: { id: number; userId: string; resetAt: Date; undone: boolean }[];
  rebuildPending: Set<string>;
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
  archive: new Map(d.archive),
  resets: d.resets.map((r) => ({ ...r })),
  rebuildPending: new Set(d.rebuildPending),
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
    archive: new Map(),
    resets: [],
    rebuildPending: new Set(),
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
          progressEpoch: 0,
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
    async getResetState(userId): Promise<ResetState> {
      const active = d.resets.filter((r) => r.userId === userId && !r.undone);
      return {
        progressEpoch: d.states.get(userId)?.progressEpoch ?? 0,
        resetCutoff:
          active.length > 0 ? new Date(Math.max(...active.map((r) => r.resetAt.getTime()))) : null,
        rebuildPending: d.rebuildPending.has(userId),
      };
    },
    async archivedEventIds(userId, ids) {
      return new Set(ids.filter((id) => d.archive.get(id)?.userId === userId));
    },
    async archiveOrphans(rows: NewEventRow[]) {
      const reset = d.resets.filter((r) => !r.undone).at(-1);
      if (!reset) return 0;
      let n = 0;
      for (const row of rows) {
        if (d.archive.has(row.id)) continue;
        d.archive.set(row.id, { ...row, serverSeq: 0, resetId: reset.id, orphan: true });
        n += 1;
      }
      return n;
    },
    async clearProjections(userId) {
      for (const map of [d.activity, d.lessons, d.cards]) {
        for (const k of [...map.keys()]) if (k.startsWith(`${userId}|`)) map.delete(k);
      }
    },
    async replayEvents(userId): Promise<ReplayEvent[]> {
      return [...d.events.values()]
        .filter(
          (e) =>
            e.userId === userId &&
            ['lesson.completed', 'daily_goal.set', 'review.graded'].includes(e.type),
        )
        .sort((a, b) => a.serverSeq - b.serverSeq)
        .map((e) => ({
          row: {
            type: e.type,
            subjectKey: e.subjectKey,
            localDate: e.localDate,
            effectiveTs: e.effectiveTs,
            clientSeq: e.clientSeq,
            deviceId: e.deviceId,
          },
          event: { payload: JSON.parse(e.payloadJson) as unknown },
        }));
    },
    async markRebuilt(userId) {
      d.rebuildPending.delete(userId);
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
    resetState: (userId) => tx(data).getResetState(userId),
    async dueCards(userId, now, limit) {
      const due = [...data.cards]
        .filter(([k, c]) => k.startsWith(`${userId}|`) && c.dueAt.getTime() <= now.getTime())
        .map(([, c]) => c)
        .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || (a.cardId < b.cardId ? -1 : 1));
      return { cards: due.slice(0, limit).map((c) => ({ ...c })), dueCount: due.length };
    },
  };

  /** Equivalente de `bo_reset_progress`: arquiva o log, zera projecoes e estado, sobe a epoca. */
  const simulateReset = (userId: string, at: Date = new Date()): number => {
    const id = data.resets.length + 1;
    data.resets.push({ id, userId, resetAt: at, undone: false });
    for (const [eid, e] of [...data.events]) {
      if (e.userId !== userId) continue;
      data.archive.set(eid, { ...e, resetId: id, orphan: false });
      data.events.delete(eid);
    }
    for (const map of [data.activity, data.lessons, data.cards]) {
      for (const k of [...map.keys()]) if (k.startsWith(`${userId}|`)) map.delete(k);
    }
    const s = data.states.get(userId);
    if (s) {
      Object.assign(s, {
        xpTotal: 0,
        streakCurrent: 0,
        streakBest: 0,
        streakLastDate: null,
        stateVersion: s.stateVersion + 1,
        progressEpoch: s.progressEpoch + 1,
      });
    }
    data.rebuildPending.delete(userId);
    return id;
  };

  /** Equivalente de `bo_undo_progress_reset`: restaura o log (mesmo server_seq), sobe a epoca, liga o rebuild. */
  const simulateUndo = (userId: string): void => {
    const reset = data.resets.filter((r) => r.userId === userId && !r.undone).at(-1);
    if (!reset) throw new Error('nenhum reset ativo');
    reset.undone = true;
    for (const [eid, e] of [...data.archive]) {
      if (e.userId !== userId || e.orphan || e.resetId !== reset.id) continue;
      data.events.set(eid, { ...e });
      data.archive.delete(eid);
    }
    const s = data.states.get(userId);
    if (s)
      Object.assign(s, { stateVersion: s.stateVersion + 1, progressEpoch: s.progressEpoch + 1 });
    data.rebuildPending.add(userId);
  };

  return {
    store,
    simulateReset,
    simulateUndo,
    /** Orfaos guardados (ADR-0007) de um usuario. */
    orphansOf: (userId: string) =>
      [...data.archive.values()].filter((e) => e.userId === userId && e.orphan),
    data: () => data,
    reads,
    /** Eventos de um usuario, para asserts. */
    eventsOf: (userId: string) => [...data.events.values()].filter((e) => e.userId === userId),
  };
}
