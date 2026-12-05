import { createHash } from 'node:crypto';
import {
  DailyGoalSetEventSchema,
  DEFAULT_DAILY_GOAL_XP,
  DEFAULT_DERIVATION_RULES,
  LessonCompletedEventSchema,
  RULES_VERSION,
  SUPPORTED_EVENT_VERSIONS,
  addDays,
  canonicalJson,
  currentGoal,
  deriveDay,
  deriveLessonProgress,
  goalForDay,
  isPlausibleDuration,
  isValidTimeZone,
  localDateOf,
  resolveEventTime,
  streakAsOf,
  summarizeStreak,
  type AuthUser,
  type DerivationRules,
  type ProgressEvent,
  type ProgressResponse,
  type SyncRequest,
  type SyncResponse,
  type SyncResult,
  type SyncState,
} from '@cifrai/shared';
import type { ContentCatalog } from '../content/catalog.js';
import type {
  DailyActivityRow,
  LessonProgressRow,
  NewEventRow,
  ProgressStateRow,
  ProgressStore,
  ProgressTx,
  StoredLessonEvent,
} from './types.js';

type RejectCode = Extract<SyncResult['code'], string>;

export interface SyncStats {
  received: number;
  accepted: number;
  duplicate: number;
  rejected: number;
  /** Contagem por codigo de rejeicao/aviso. Nunca carrega payload. */
  codes: Record<string, number>;
}

export interface SyncOutcome {
  response: SyncResponse;
  stats: SyncStats;
}

export interface ProgressServiceDeps {
  store: ProgressStore;
  catalog: ContentCatalog;
  rules?: Partial<DerivationRules>;
  now?: () => Date;
}

interface Candidate {
  index: number;
  rawId: string;
  id: string;
  event: ProgressEvent;
  hash: string;
  warning: boolean;
}

interface Placed extends Candidate {
  row: NewEventRow;
}

const hashEvent = (event: ProgressEvent): string =>
  createHash('sha256')
    .update(
      canonicalJson({
        type: event.type,
        schemaVersion: event.schemaVersion,
        payload: event.payload,
        clientTs: event.clientTs,
        deviceId: event.deviceId,
        clientSeq: event.clientSeq,
      }),
    )
    .digest('hex');

const maxIso = (a: string, b: string) => (a > b ? a : b);

/** Regras de negocio do sync e do progresso. Sem SQL: tudo passa pelo `ProgressStore`. */
export class ProgressService {
  private readonly rules: DerivationRules;
  private readonly now: () => Date;

  constructor(private readonly deps: ProgressServiceDeps) {
    this.rules = { ...DEFAULT_DERIVATION_RULES, ...deps.rules };
    this.now = deps.now ?? (() => new Date());
  }

  /** Validacao estrutural de um evento, sem tocar no banco. */
  private validate(
    raw: Record<string, unknown>,
    user: AuthUser,
    requestDeviceId: string,
  ): { candidate: Omit<Candidate, 'index' | 'rawId'> } | { code: RejectCode } {
    const type = raw.type;
    if (type !== 'lesson.completed' && type !== 'daily_goal.set') {
      return { code: 'UNSUPPORTED_EVENT_TYPE' };
    }
    const version = raw.schemaVersion;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      return { code: 'INVALID_PAYLOAD' };
    }
    if (!(SUPPORTED_EVENT_VERSIONS[type] as readonly number[]).includes(version)) {
      return { code: 'UNSUPPORTED_SCHEMA_VERSION' };
    }
    // ADR-0002 item 1: fuso invalido cai no fuso do perfil em vez de perder o fato.
    const clientTz =
      typeof raw.clientTz === 'string' && isValidTimeZone(raw.clientTz)
        ? raw.clientTz
        : user.timezone;
    const parsed = (
      type === 'lesson.completed' ? LessonCompletedEventSchema : DailyGoalSetEventSchema
    ).safeParse({ ...raw, clientTz });
    if (!parsed.success) return { code: 'INVALID_PAYLOAD' };
    const event: ProgressEvent = parsed.data;
    if (event.deviceId.toLowerCase() !== requestDeviceId) return { code: 'DEVICE_MISMATCH' };

    let warning = false;
    if (event.type === 'lesson.completed') {
      const lesson = this.deps.catalog.lessonById(event.payload.lessonId);
      if (!lesson) return { code: 'UNKNOWN_CONTENT_REF' };
      warning = !isPlausibleDuration(
        event.payload.durationSeconds,
        lesson.exerciseCount,
        this.rules.minSecondsPerExercise,
      );
    }
    return {
      candidate: { id: event.eventId.toLowerCase(), event, hash: hashEvent(event), warning },
    };
  }

  async sync(user: AuthUser, req: SyncRequest): Promise<SyncOutcome> {
    const receivedAt = this.now();
    const deviceId = req.deviceId.toLowerCase();
    const guestId = req.guestClaim?.guestId.toLowerCase() ?? null;
    const results: SyncResult[] = new Array<SyncResult>(req.events.length);
    const reject = (index: number, rawId: string, code: RejectCode) => {
      results[index] = { eventId: rawId, status: 'rejected', code };
    };

    const pending: Candidate[] = [];
    const seenInBatch = new Map<string, string>();
    req.events.forEach((raw, index) => {
      const rawId = raw.eventId;
      const verdict = this.validate(raw, user, deviceId);
      if ('code' in verdict) return reject(index, rawId, verdict.code);
      const { candidate } = verdict;
      const previous = seenInBatch.get(candidate.id);
      if (previous !== undefined) {
        if (previous === candidate.hash) results[index] = { eventId: rawId, status: 'duplicate' };
        else reject(index, rawId, 'EVENT_ID_CONFLICT');
        return;
      }
      seenInBatch.set(candidate.id, candidate.hash);
      pending.push({ ...candidate, index, rawId });
    });

    const state = await this.deps.store.transaction((tx) =>
      this.applyBatch(
        tx,
        user,
        { deviceId, guestId, sentAt: req.sentAt },
        pending,
        results,
        receivedAt,
      ),
    );

    const stats: SyncStats = {
      received: results.length,
      accepted: 0,
      duplicate: 0,
      rejected: 0,
      codes: {},
    };
    for (const r of results) {
      stats[r.status] += 1;
      if (r.code) stats.codes[r.code] = (stats.codes[r.code] ?? 0) + 1;
    }
    return {
      response: { results, state, serverTime: this.now().toISOString() },
      stats,
    };
  }

  private async applyBatch(
    tx: ProgressTx,
    user: AuthUser,
    batch: { deviceId: string; guestId: string | null; sentAt: string },
    pending: Candidate[],
    results: SyncResult[],
    receivedAt: Date,
  ): Promise<SyncState> {
    const state = await tx.lockState(user.id, DEFAULT_DAILY_GOAL_XP);
    const verdictFor = (
      c: Candidate,
      existing: { userId: string; payloadHash: string },
    ): SyncResult => {
      if (existing.userId !== user.id) {
        return { eventId: c.rawId, status: 'rejected', code: 'EVENT_OWNED_BY_OTHER' };
      }
      return existing.payloadHash === c.hash
        ? { eventId: c.rawId, status: 'duplicate' }
        : { eventId: c.rawId, status: 'rejected', code: 'EVENT_ID_CONFLICT' };
    };

    // 1. Classificacao por id (ADR-0002 item 2).
    let fresh: Candidate[] = [];
    if (pending.length > 0) {
      const existing = await tx.findEvents(pending.map((c) => c.id));
      for (const c of pending) {
        const found = existing.get(c.id);
        if (found) results[c.index] = verdictFor(c, found);
        else fresh.push(c);
      }
    }

    // 2. Claim de convidado (item 7): so quando ha o que gravar.
    if (batch.guestId !== null && fresh.length > 0) {
      let owner = await tx.findGuestClaim(batch.guestId);
      if (owner === null) {
        const created = await tx.insertGuestClaim(batch.guestId, user.id, receivedAt);
        owner = created ? user.id : await tx.findGuestClaim(batch.guestId);
      }
      if (owner !== user.id) {
        for (const c of fresh) {
          results[c.index] = {
            eventId: c.rawId,
            status: 'rejected',
            code: 'GUEST_ALREADY_CLAIMED',
          };
        }
        fresh = [];
      }
    }

    // 3. Tempo efetivo, data local e LATE; depois insercao em massa.
    const device = await tx.findDevice(user.id, batch.deviceId);
    const placed: Placed[] = fresh.map((c) => {
      const time = resolveEventTime(
        {
          clientTs: c.event.clientTs,
          clientTz: c.event.clientTz,
          sentAt: batch.sentAt,
          receivedAt: receivedAt.toISOString(),
          deviceLastEffectiveTs: device?.lastEffectiveTs?.toISOString() ?? null,
          accountCreatedAt: user.createdAt,
          guestEvent: batch.guestId !== null,
        },
        this.rules,
      );
      return {
        ...c,
        row: {
          id: c.id,
          userId: user.id,
          deviceId: batch.deviceId,
          clientSeq: c.event.clientSeq,
          type: c.event.type,
          schemaVersion: c.event.schemaVersion,
          contentVersion: c.event.contentVersion,
          subjectKey: c.event.type === 'lesson.completed' ? c.event.payload.lessonId : 'daily_goal',
          payloadJson: JSON.stringify(c.event.payload),
          payloadHash: c.hash,
          clientTs: new Date(c.event.clientTs),
          effectiveTs: new Date(time.effectiveTs),
          receivedAt,
          clientTz: c.event.clientTz,
          localDate: time.localDate,
          late: time.late,
          guestId: batch.guestId,
        },
      };
    });

    // Ordem de insercao deterministica por id: dois lotes que se cruzam travam as PKs na mesma ordem.
    placed.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let accepted = placed;
    if (placed.length > 0) {
      const { duplicateIndexes } = await tx.insertEvents(placed.map((p) => p.row));
      if (duplicateIndexes.length > 0) {
        // Rede de seguranca: corrida na PK. Reconsulta e reclassifica.
        const lost = new Set(duplicateIndexes);
        const racers = duplicateIndexes.map((i) => placed[i]!);
        const existing = await tx.findEvents(racers.map((p) => p.id));
        for (const p of racers) {
          const found = existing.get(p.id);
          results[p.index] = found
            ? verdictFor(p, found)
            : { eventId: p.rawId, status: 'rejected', code: 'EVENT_ID_CONFLICT' };
        }
        accepted = placed.filter((_, i) => !lost.has(i));
      }
      for (const p of accepted) {
        results[p.index] = {
          eventId: p.rawId,
          status: 'accepted',
          ...(p.warning ? { code: 'IMPLAUSIBLE_DURATION' as const } : {}),
        };
      }
    }

    // 4 e 5. Efeito do lote, calculado em memoria e gravado em massa.
    const stateTz = this.todayZone(accepted, user);
    const today = localDateOf(receivedAt.toISOString(), stateTz);
    let next = state;
    if (accepted.length > 0) {
      next = await this.project(tx, user, state, accepted, batch, device, today, receivedAt);
      await tx.saveState(user.id, next, receivedAt);
    }

    const todayRow = (await tx.dailyActivity(user.id, [today]))[0];
    const streak = streakAsOf(
      { current: next.streakCurrent, best: next.streakBest, lastDate: next.streakLastDate },
      today,
    );
    return {
      xpTotal: next.xpTotal,
      todayXp: todayRow?.xp ?? 0,
      dailyGoalXp: next.dailyGoalXp,
      streak: { current: streak.current, best: streak.best, lastDate: streak.lastDate },
      reviewDueCount: await tx.reviewDueCount(user.id, receivedAt),
      rulesVersion: next.rulesVersion,
      stateVersion: next.stateVersion,
    };
  }

  /** "Hoje" do aluno: fuso do evento mais recente do lote; sem eventos novos, o fuso do perfil. */
  private todayZone(accepted: Placed[], user: AuthUser): string {
    let best: Placed | undefined;
    for (const p of accepted) {
      if (!best || p.row.effectiveTs.getTime() >= best.row.effectiveTs.getTime()) best = p;
    }
    return best?.row.clientTz ?? user.timezone;
  }

  private async project(
    tx: ProgressTx,
    user: AuthUser,
    state: ProgressStateRow,
    accepted: Placed[],
    batch: { deviceId: string; guestId: string | null },
    device: { lastEffectiveTs: Date | null; lastClientSeq: number | null } | null,
    today: string,
    receivedAt: Date,
  ): Promise<ProgressStateRow> {
    const lessonOf = (id: string) => this.deps.catalog.lessonById(id);
    const lessonEvents = accepted.filter((p) => p.row.type === 'lesson.completed');
    const goalSets = accepted.filter((p) => p.row.type === 'daily_goal.set');
    const goalEvents = await tx.goalEvents(user.id);

    // Dias afetados: os dos eventos novos e, se a meta mudou, os dias recentes ja registrados.
    const dates = new Set(lessonEvents.map((p) => p.row.localDate));
    if (goalSets.length > 0) {
      const windowStart = addDays(today, -this.rules.streakBackfillDays);
      const earliest = goalSets.map((p) => p.row.localDate).sort()[0]!;
      for (const row of await tx.dailyActivitySince(
        user.id,
        earliest > windowStart ? earliest : windowStart,
      )) {
        dates.add(row.date);
      }
    }

    let xpDelta = 0;
    let streakChanged = false;
    if (dates.size > 0) {
      const list = [...dates];
      const oldRows = await tx.dailyActivity(user.id, list);
      const stored = await tx.lessonEventsForDays(user.id, list);
      const oldByDate = new Map(oldRows.map((r) => [r.date, r]));
      const byDate = new Map<string, StoredLessonEvent[]>();
      for (const e of stored) byDate.set(e.localDate, [...(byDate.get(e.localDate) ?? []), e]);

      const changed: DailyActivityRow[] = [];
      for (const [date, events] of byDate) {
        const day = deriveDay(events, lessonOf, goalForDay(goalEvents, date), this.rules);
        const row: DailyActivityRow = {
          date,
          xp: day.xp,
          lessonsCompleted: day.lessonsCompleted,
          goalXp: day.goalXp,
          goalMet: day.goalMet,
          countsForStreak: day.countsForStreak,
        };
        const old = oldByDate.get(date);
        xpDelta += row.xp - (old?.xp ?? 0);
        if ((old?.countsForStreak ?? false) !== row.countsForStreak) streakChanged = true;
        if (!old || JSON.stringify(old) !== JSON.stringify(row)) changed.push(row);
      }
      if (changed.length > 0) await tx.upsertDailyActivity(user.id, changed);
    }

    if (lessonEvents.length > 0) {
      const lessonIds = [...new Set(lessonEvents.map((p) => p.row.subjectKey))];
      const facts = await tx.lessonEventsForLessons(user.id, lessonIds);
      const rows: LessonProgressRow[] = [];
      for (const lessonId of lessonIds) {
        const lesson = lessonOf(lessonId);
        const plausible = facts.filter(
          (f) =>
            f.lessonId === lessonId &&
            lesson !== undefined &&
            isPlausibleDuration(
              f.durationSeconds,
              lesson.exerciseCount,
              this.rules.minSecondsPerExercise,
            ),
        );
        const derived = deriveLessonProgress(plausible);
        if (derived) {
          rows.push({
            lessonId,
            completions: derived.completions,
            bestScore: derived.bestScore,
            firstCompletedAt: new Date(derived.firstCompletedAt),
            lastCompletedAt: new Date(derived.lastCompletedAt),
          });
        }
      }
      if (rows.length > 0) await tx.upsertLessonProgress(user.id, rows);
    }

    const summary = streakChanged
      ? summarizeStreak(await tx.streakDays(user.id))
      : { current: state.streakCurrent, best: state.streakBest, lastDate: state.streakLastDate };

    const maxEffective = accepted.map((p) => p.row.effectiveTs.toISOString()).reduce(maxIso);
    const lastEffective = device?.lastEffectiveTs
      ? new Date(maxIso(device.lastEffectiveTs.toISOString(), maxEffective))
      : new Date(maxEffective);
    const lastSeq = Math.max(device?.lastClientSeq ?? 0, ...accepted.map((p) => p.row.clientSeq));
    await tx.upsertDevice(user.id, batch.deviceId, lastEffective, lastSeq, receivedAt);
    if (batch.guestId !== null) await tx.addGuestClaimCount(batch.guestId, accepted.length);

    return {
      xpTotal: Math.max(0, state.xpTotal + xpDelta),
      streakCurrent: summary.current,
      streakBest: Math.max(summary.best, state.streakBest),
      streakLastDate: summary.lastDate,
      dailyGoalXp: goalSets.length > 0 ? currentGoal(goalEvents) : state.dailyGoalXp,
      rulesVersion: RULES_VERSION,
      stateVersion: state.stateVersion + 1,
    };
  }

  /** `GET /v1/progress`: estado completo. O "hoje" vem de `tz` (padrao: fuso do perfil). */
  async getProgress(
    user: AuthUser,
    query: { tz?: string | undefined; days: number },
  ): Promise<ProgressResponse> {
    const now = this.now();
    const today = localDateOf(now.toISOString(), query.tz ?? user.timezone);
    const from = addDays(today, -(query.days - 1));
    const snap = await this.deps.store.snapshot(user.id, from, now);
    const base = snap.state;
    const streak = streakAsOf(
      {
        current: base?.streakCurrent ?? 0,
        best: base?.streakBest ?? 0,
        lastDate: base?.streakLastDate ?? null,
      },
      today,
    );
    const todayRow = snap.history.find((h) => h.date === today);
    return {
      today,
      state: {
        xpTotal: base?.xpTotal ?? 0,
        todayXp: todayRow?.xp ?? 0,
        dailyGoalXp: base?.dailyGoalXp ?? DEFAULT_DAILY_GOAL_XP,
        streak: { current: streak.current, best: streak.best, lastDate: streak.lastDate },
        reviewDueCount: snap.reviewDueCount,
        rulesVersion: base?.rulesVersion ?? RULES_VERSION,
        stateVersion: base?.stateVersion ?? 0,
      },
      lessons: snap.lessons.map((l) => ({
        lessonId: l.lessonId,
        completions: l.completions,
        bestScore: l.bestScore,
        firstCompletedAt: l.firstCompletedAt?.toISOString() ?? null,
        lastCompletedAt: l.lastCompletedAt?.toISOString() ?? null,
      })),
      history: snap.history,
      reviewCards: snap.reviewCards.map((c) => ({
        cardId: c.cardId,
        easiness: c.easiness,
        intervalDays: c.intervalDays,
        repetitions: c.repetitions,
        dueAt: c.dueAt.toISOString(),
        lastReviewedAt: c.lastReviewedAt?.toISOString() ?? null,
      })),
      serverTime: now.toISOString(),
    };
  }
}
