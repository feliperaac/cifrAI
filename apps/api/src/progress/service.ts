import { createHash } from 'node:crypto';
import {
  DEFAULT_DAILY_GOAL_XP,
  DEFAULT_DERIVATION_RULES,
  EVENT_SCHEMA_BY_TYPE,
  EVENT_TYPES,
  RULES_VERSION,
  SUPPORTED_EVENT_VERSIONS,
  addDays,
  canonicalJson,
  currentGoal,
  deriveDay,
  eventSubjectKey,
  extendCard,
  goalForDay,
  isKnownReviewCardId,
  isPlausibleDuration,
  isValidTimeZone,
  lessonIdOfExercise,
  localDateOf,
  mergeLessonProgress,
  replayCard,
  resolveEventTime,
  streakAsOf,
  summarizeStreak,
  type AuthUser,
  type CardGradeEvent,
  type CardState,
  type DerivationRules,
  type EventType,
  type AnyProgressEvent,
  type ProgressResponse,
  type ReviewDueQuery,
  type ReviewDueResponse,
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
  ReviewCardRow,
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
  /**
   * So para o log do servidor: quantos `EVENT_ID_CONFLICT` eram, na verdade, id de OUTRO usuario. O cliente
   * recebe o mesmo codigo nos dois casos (nao revela a existencia do id); aqui so ha uma contagem.
   */
  eventIdOwnedByOther: number;
}

/** Limites antiabuso do sync (F1-22). Os padroes sao os documentados no ADR-0002 (emenda). */
export interface SyncLimits {
  /** Eventos gravados por usuario por dia UTC (por `RECEIVED_AT`). */
  dailyEventQuota: number;
  /** guestIds distintos que um usuario pode vincular. */
  maxGuestClaimsPerUser: number;
}

export const DEFAULT_SYNC_LIMITS: SyncLimits = { dailyEventQuota: 500, maxGuestClaimsPerUser: 3 };

const DAY_MS = 86_400_000;
const startOfUtcDay = (d: Date) => new Date(Math.floor(d.getTime() / DAY_MS) * DAY_MS);

export interface SyncOutcome {
  response: SyncResponse;
  stats: SyncStats;
}

export interface ProgressServiceDeps {
  store: ProgressStore;
  catalog: ContentCatalog;
  rules?: Partial<DerivationRules>;
  limits?: Partial<SyncLimits>;
  now?: () => Date;
}

interface Candidate {
  index: number;
  rawId: string;
  id: string;
  event: AnyProgressEvent;
  hash: string;
  warning: boolean;
}

interface Placed extends Candidate {
  row: NewEventRow;
}

const hashEvent = (event: AnyProgressEvent): string =>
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

const toReviewCardEntry = (c: ReviewCardRow) => ({
  cardId: c.cardId,
  easiness: c.easiness,
  intervalDays: c.intervalDays,
  repetitions: c.repetitions,
  dueAt: c.dueAt.toISOString(),
  lastReviewedAt: c.lastReviewedAt?.toISOString() ?? null,
});

const maxIso = (a: string, b: string) => (a > b ? a : b);

/** Regras de negocio do sync e do progresso. Sem SQL: tudo passa pelo `ProgressStore`. */
export class ProgressService {
  private readonly rules: DerivationRules;
  private readonly limits: SyncLimits;
  private readonly now: () => Date;

  constructor(private readonly deps: ProgressServiceDeps) {
    this.rules = { ...DEFAULT_DERIVATION_RULES, ...deps.rules };
    this.limits = { ...DEFAULT_SYNC_LIMITS, ...deps.limits };
    this.now = deps.now ?? (() => new Date());
  }

  /** Validacao estrutural de um evento, sem tocar no banco. */
  private validate(
    raw: Record<string, unknown>,
    user: AuthUser,
    requestDeviceId: string,
  ): { candidate: Omit<Candidate, 'index' | 'rawId'> } | { code: RejectCode } {
    const type = raw.type;
    if (typeof type !== 'string' || !(EVENT_TYPES as readonly string[]).includes(type)) {
      return { code: 'UNSUPPORTED_EVENT_TYPE' };
    }
    const eventType = type as EventType;
    const version = raw.schemaVersion;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      return { code: 'INVALID_PAYLOAD' };
    }
    if (!(SUPPORTED_EVENT_VERSIONS[eventType] as readonly number[]).includes(version)) {
      return { code: 'UNSUPPORTED_SCHEMA_VERSION' };
    }
    // ADR-0002 item 1: fuso invalido cai no fuso do perfil em vez de perder o fato.
    const clientTz =
      typeof raw.clientTz === 'string' && isValidTimeZone(raw.clientTz)
        ? raw.clientTz
        : user.timezone;
    const parsed = EVENT_SCHEMA_BY_TYPE[eventType].safeParse({ ...raw, clientTz });
    if (!parsed.success) return { code: 'INVALID_PAYLOAD' };
    const event: AnyProgressEvent = parsed.data;
    if (event.deviceId.toLowerCase() !== requestDeviceId) return { code: 'DEVICE_MISMATCH' };

    // Referencia de conteudo: licao (ou a licao do exercicio) precisa existir, aposentada ou nao.
    // Cartao de revisao: precisa estar no catalogo de cartoes (acordes do CHORD_CATALOG, ver review-cards.ts).
    let warning = false;
    if (event.type === 'review.graded' && !isKnownReviewCardId(event.payload.cardId)) {
      return { code: 'UNKNOWN_CONTENT_REF' };
    }
    if (event.type === 'lesson.completed' || event.type === 'exercise.answered') {
      const lessonId =
        event.type === 'lesson.completed'
          ? event.payload.lessonId
          : lessonIdOfExercise(event.payload.exerciseId);
      const lesson = this.deps.catalog.lessonById(lessonId);
      if (!lesson) return { code: 'UNKNOWN_CONTENT_REF' };
      if (event.type === 'lesson.completed') {
        warning = !isPlausibleDuration(
          event.payload.durationSeconds,
          lesson.exerciseCount,
          this.rules.minSecondsPerExercise,
        );
      }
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

    const ownership = { count: 0 };
    const state = await this.deps.store.transaction((tx) => {
      // A transacao pode ser repetida pelo store: o contador comeca do zero a cada tentativa.
      ownership.count = 0;
      return this.applyBatch(
        tx,
        user,
        { deviceId, guestId, sentAt: req.sentAt },
        pending,
        results,
        receivedAt,
        ownership,
      );
    });

    const stats: SyncStats = {
      received: results.length,
      accepted: 0,
      duplicate: 0,
      rejected: 0,
      codes: {},
      eventIdOwnedByOther: ownership.count,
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
    ownership: { count: number },
  ): Promise<SyncState> {
    const state = await tx.lockState(user.id, DEFAULT_DAILY_GOAL_XP);
    const verdictFor = (
      c: Candidate,
      existing: { userId: string; payloadHash: string },
    ): SyncResult => {
      if (existing.userId !== user.id) {
        // Mesmo codigo de um conflito de hash: o cliente nao aprende que o id existe em outra conta.
        ownership.count += 1;
        return { eventId: c.rawId, status: 'rejected', code: 'EVENT_ID_CONFLICT' };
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

    // 2. Cota diaria (dia UTC por RECEIVED_AT, que o cliente nao controla): so eventos novos consomem;
    // duplicados e rejeitados nao. Passou da cota, o evento e rejeitado de forma definitiva.
    // Vem antes do claim para uma conta sem cota nao criar linhas em GUEST_CLAIMS a toa.
    if (fresh.length > 0) {
      const used = await tx.countEventsReceivedSince(user.id, startOfUtcDay(receivedAt));
      const room = Math.max(0, this.limits.dailyEventQuota - used);
      if (fresh.length > room) {
        for (const c of fresh.slice(room)) {
          results[c.index] = { eventId: c.rawId, status: 'rejected', code: 'DAILY_QUOTA_EXCEEDED' };
        }
        fresh = fresh.slice(0, room);
      }
    }

    // 2b. Claim de convidado (item 7): so quando ha o que gravar.
    // Os pisos de tempo so sao relaxados para claim NOVO ou RECENTE (dentro de guestClaimMaxAgeDays);
    // um claim antigo continua aceitando os eventos, mas sob os pisos normais de conta.
    let guestRelaxed = false;
    if (batch.guestId !== null && fresh.length > 0) {
      const rejectAll = (code: RejectCode) => {
        for (const c of fresh) results[c.index] = { eventId: c.rawId, status: 'rejected', code };
        fresh = [];
      };
      let claim = await tx.findGuestClaim(batch.guestId);
      if (claim === null) {
        if ((await tx.countGuestClaims(user.id)) >= this.limits.maxGuestClaimsPerUser) {
          rejectAll('GUEST_CLAIM_LIMIT');
        } else if (await tx.insertGuestClaim(batch.guestId, user.id, receivedAt)) {
          claim = { userId: user.id, claimedAt: receivedAt };
        } else {
          claim = await tx.findGuestClaim(batch.guestId);
        }
      }
      if (fresh.length > 0) {
        if (claim === null || claim.userId !== user.id) rejectAll('GUEST_ALREADY_CLAIMED');
        else {
          const age = receivedAt.getTime() - claim.claimedAt.getTime();
          guestRelaxed = age <= this.rules.guestClaimMaxAgeDays * DAY_MS;
        }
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
          guestEvent: guestRelaxed,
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
          subjectKey: eventSubjectKey(c.event),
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
    // So `lesson.completed` e `daily_goal.set` alteram XP, streak, meta e licoes. Os demais tipos
    // (exercise.answered, review.graded, practice.self_reported) ficam so no log e nao passam daqui.
    const lessonEvents = accepted.filter((p) => p.row.type === 'lesson.completed');
    const goalSets = accepted.filter((p) => p.row.type === 'daily_goal.set');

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

    // Metas: so as dos dias afetados em diante, mais a ultima anterior (nao le o historico inteiro).
    // Sem dia afetado, so a meta vigente importa: o `fromDate` no futuro devolve apenas a ultima.
    const goalEvents =
      dates.size > 0 || goalSets.length > 0
        ? await tx.goalEvents(user.id, dates.size > 0 ? [...dates].sort()[0]! : '9999-12-31')
        : [];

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
      // Progresso por licao: soma os eventos NOVOS (plausiveis) ao que ja esta gravado. Igual a reler o
      // log inteiro, porque o log so cresce e cada evento entra uma vez (idempotencia por eventId).
      const lessonIds = [...new Set(lessonEvents.map((p) => p.row.subjectKey))];
      const current = new Map(
        (await tx.lessonProgress(user.id, lessonIds)).map((r) => [r.lessonId, r]),
      );
      const rows: LessonProgressRow[] = [];
      for (const lessonId of lessonIds) {
        const lesson = lessonOf(lessonId);
        const added = lessonEvents
          .filter(
            (p) =>
              p.row.subjectKey === lessonId &&
              lesson !== undefined &&
              isPlausibleDuration(
                (p.event.payload as { durationSeconds: number }).durationSeconds,
                lesson.exerciseCount,
                this.rules.minSecondsPerExercise,
              ),
          )
          .map((p) => {
            const payload = p.event.payload as {
              exercisesTotal: number;
              exercisesCorrect: number;
            };
            return {
              effectiveTs: p.row.effectiveTs.toISOString(),
              exercisesTotal: payload.exercisesTotal,
              exercisesCorrect: payload.exercisesCorrect,
            };
          });
        const prev = current.get(lessonId);
        const derived = mergeLessonProgress(
          prev && prev.firstCompletedAt && prev.lastCompletedAt
            ? {
                completions: prev.completions,
                bestScore: prev.bestScore,
                firstCompletedAt: prev.firstCompletedAt.toISOString(),
                lastCompletedAt: prev.lastCompletedAt.toISOString(),
              }
            : null,
          added,
        );
        if (derived && added.length > 0) {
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

    await this.projectReviews(tx, user.id, accepted);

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

  /**
   * Revisao espacada (ADR-0002 item 4). SM-2 depende da ordem, entao o cartao e sempre o resultado da dobra
   * das notas em ordem canonica. Caminho rapido: notas novas todas POSTERIORES ao ultimo `lastReviewedAt` do
   * cartao somam sobre a projecao gravada. Qualquer outro caso (fora de ordem, empate, cartao sem linha ou
   * empate entre as novas) faz replay LOCALIZADO: so as notas daquele `(userId, cardId)` no log, que ja
   * inclui as recem-inseridas e as LATE. Nunca relê o historico do usuario.
   */
  private async projectReviews(tx: ProgressTx, userId: string, accepted: Placed[]): Promise<void> {
    const byCard = new Map<string, CardGradeEvent[]>();
    for (const p of accepted) {
      if (p.row.type !== 'review.graded') continue;
      const grade = (p.event.payload as { grade: number }).grade;
      const list = byCard.get(p.row.subjectKey) ?? [];
      // serverSeq real so existe no banco; o placeholder 0 so e usado se nao houver empate (ver abaixo).
      list.push({
        grade,
        effectiveTs: p.row.effectiveTs.toISOString(),
        deviceId: p.row.deviceId,
        clientSeq: p.row.clientSeq,
        serverSeq: 0,
      });
      byCard.set(p.row.subjectKey, list);
    }
    if (byCard.size === 0) return;

    const cardIds = [...byCard.keys()];
    const current = new Map((await tx.reviewCards(userId, cardIds)).map((c) => [c.cardId, c]));
    const toState = (row: ReviewCardRow | undefined): CardState | null =>
      row && row.lastReviewedAt
        ? {
            easiness: row.easiness,
            intervalDays: row.intervalDays,
            repetitions: row.repetitions,
            dueAt: row.dueAt.toISOString(),
            lastReviewedAt: row.lastReviewedAt.toISOString(),
          }
        : null;
    const hasTie = (events: CardGradeEvent[]) =>
      new Set(events.map((e) => `${e.effectiveTs}|${e.deviceId}|${e.clientSeq}`)).size !==
      events.length;

    const results = new Map<string, CardState | null>();
    const needReplay: string[] = [];
    for (const [cardId, added] of byCard) {
      const extended = hasTie(added) ? null : extendCard(toState(current.get(cardId)), added);
      if (extended) results.set(cardId, extended);
      else needReplay.push(cardId);
    }
    if (needReplay.length > 0) {
      const log = new Map<string, CardGradeEvent[]>();
      for (const e of await tx.reviewEventsForCards(userId, needReplay)) {
        const key = e.cardId;
        log.set(key, [...(log.get(key) ?? []), e]);
      }
      for (const cardId of needReplay) results.set(cardId, replayCard(log.get(cardId) ?? []));
    }

    const rows: ReviewCardRow[] = [];
    for (const [cardId, card] of results) {
      if (!card) continue;
      rows.push({
        cardId,
        easiness: card.easiness,
        intervalDays: card.intervalDays,
        repetitions: card.repetitions,
        dueAt: new Date(card.dueAt),
        lastReviewedAt: new Date(card.lastReviewedAt),
      });
    }
    await tx.upsertReviewCards(userId, rows);
  }

  /** `GET /v1/review/due`: cartoes vencidos agora, do mais atrasado ao menos. */
  async reviewDue(user: AuthUser, query: ReviewDueQuery): Promise<ReviewDueResponse> {
    const now = this.now();
    const due = await this.deps.store.dueCards(user.id, now, query.limit);
    return {
      cards: due.cards.map(toReviewCardEntry),
      dueCount: due.dueCount,
      serverTime: now.toISOString(),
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
      reviewCards: snap.reviewCards.map(toReviewCardEntry),
      serverTime: now.toISOString(),
    };
  }
}
