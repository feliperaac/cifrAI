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
  eventSubjectKey,
  isKnownReviewCardId,
  isPlausibleDuration,
  isValidTimeZone,
  lessonIdOfExercise,
  localDateOf,
  resolveEventTime,
  streakAsOf,
  type AuthUser,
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
import { projectEvents, type ProjectionContext } from './projection.js';
import { rebuildUserProjections } from './rebuild.js';
import type {
  NewEventRow,
  ProgressStateRow,
  ProgressStore,
  ProgressTx,
  ReviewCardRow,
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
  /** Eventos recusados por `PROGRESS_RESET` que foram guardados como orfaos (ADR-0007). */
  orphaned: number;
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
  private readonly ctx: ProjectionContext;

  constructor(private readonly deps: ProgressServiceDeps) {
    this.rules = { ...DEFAULT_DERIVATION_RULES, ...deps.rules };
    this.limits = { ...DEFAULT_SYNC_LIMITS, ...deps.limits };
    this.now = deps.now ?? (() => new Date());
    this.ctx = { catalog: deps.catalog, rules: this.rules };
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

    const counters = { ownedByOther: 0, orphaned: 0 };
    const state = await this.deps.store.transaction((tx) => {
      // A transacao pode ser repetida pelo store: os contadores comecam do zero a cada tentativa.
      counters.ownedByOther = 0;
      counters.orphaned = 0;
      return this.applyBatch(
        tx,
        user,
        { deviceId, guestId, sentAt: req.sentAt, progressEpoch: req.progressEpoch },
        pending,
        results,
        receivedAt,
        counters,
      );
    });

    const stats: SyncStats = {
      received: results.length,
      accepted: 0,
      duplicate: 0,
      rejected: 0,
      codes: {},
      eventIdOwnedByOther: counters.ownedByOther,
      orphaned: counters.orphaned,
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

  /** Linha do log para um candidato: tempo efetivo, data local e LATE (ADR-0002 item 3). */
  private place(
    c: Candidate,
    user: AuthUser,
    batch: { deviceId: string; guestId: string | null; sentAt: string },
    device: { lastEffectiveTs: Date | null } | null,
    receivedAt: Date,
    guestRelaxed: boolean,
  ): Placed {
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
  }

  private async applyBatch(
    tx: ProgressTx,
    user: AuthUser,
    batch: {
      deviceId: string;
      guestId: string | null;
      sentAt: string;
      progressEpoch?: number | undefined;
    },
    pending: Candidate[],
    results: SyncResult[],
    receivedAt: Date,
    counters: { ownedByOther: number; orphaned: number },
  ): Promise<SyncState> {
    let state = await tx.lockState(user.id, DEFAULT_DAILY_GOAL_XP);
    // Com a linha travada: se um "desfazer reset" deixou as projecoes defasadas, reconstroi antes de qualquer coisa.
    const reset = await tx.getResetState(user.id);
    if (reset.rebuildPending) {
      state = await rebuildUserProjections(tx, this.ctx, user.id, state, receivedAt);
    }
    const verdictFor = (
      c: Candidate,
      existing: { userId: string; payloadHash: string },
    ): SyncResult => {
      if (existing.userId !== user.id) {
        // Mesmo codigo de um conflito de hash: o cliente nao aprende que o id existe em outra conta.
        counters.ownedByOther += 1;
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

    // 1b. Reset de progresso (ADR-0007). Evento ja arquivado, de epoca antiga ou anterior ao reset: PROGRESS_RESET.
    // O que o aparelho produziu offline NAO e descartado: vai para o arquivo como orfao (sem server_seq, fora das
    // projecoes e da cota). So gera orfao se ha reset ativo; depois de um desfazer, evento de epoca antiga entra normal.
    const orphans: Placed[] = [];
    const orphan = (p: Placed) => {
      results[p.index] = { eventId: p.rawId, status: 'rejected', code: 'PROGRESS_RESET' };
      orphans.push(p);
    };
    const cutoff = reset.resetCutoff;
    const device = await tx.findDevice(user.id, batch.deviceId);
    if (fresh.length > 0 && cutoff !== null) {
      const archived = await tx.archivedEventIds(
        user.id,
        fresh.map((c) => c.id),
      );
      const stale = batch.progressEpoch !== undefined && batch.progressEpoch < state.progressEpoch;
      const kept: Candidate[] = [];
      for (const c of fresh) {
        if (archived.has(c.id)) {
          results[c.index] = { eventId: c.rawId, status: 'rejected', code: 'PROGRESS_RESET' };
          continue;
        }
        // Tempo estrito (sem o alivio do convidado): se ja e anterior ao reset, o relaxado tambem e.
        const p = this.place(c, user, batch, device, receivedAt, false);
        if (stale || p.row.effectiveTs.getTime() < cutoff.getTime()) orphan(p);
        else kept.push(c);
      }
      fresh = kept;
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
    let placed: Placed[] = fresh.map((c) =>
      this.place(c, user, batch, device, receivedAt, guestRelaxed),
    );
    if (cutoff !== null) {
      // Com o alivio do convidado o tempo efetivo pode cair antes do reset mesmo quando o estrito nao caiu.
      const [late, current] = [
        placed.filter((p) => p.row.effectiveTs.getTime() < cutoff.getTime()),
        placed.filter((p) => p.row.effectiveTs.getTime() >= cutoff.getTime()),
      ];
      late.forEach(orphan);
      placed = current;
    }

    if (orphans.length > 0) {
      // Ordem por id: dois lotes que se cruzam travam as PKs do arquivo na mesma ordem.
      const rows = orphans
        .map((p) => p.row)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      counters.orphaned = await tx.archiveOrphans(rows);
    }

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
      progressEpoch: next.progressEpoch,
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

  /** Projecoes do lote (dobra compartilhada com o rebuild) mais o que e so do sync: aparelho e claim de convidado. */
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
    const next = await projectEvents(tx, this.ctx, user.id, state, accepted, today);
    const maxEffective = accepted.map((p) => p.row.effectiveTs.toISOString()).reduce(maxIso);
    const lastEffective = device?.lastEffectiveTs
      ? new Date(maxIso(device.lastEffectiveTs.toISOString(), maxEffective))
      : new Date(maxEffective);
    const lastSeq = Math.max(device?.lastClientSeq ?? 0, ...accepted.map((p) => p.row.clientSeq));
    await tx.upsertDevice(user.id, batch.deviceId, lastEffective, lastSeq, receivedAt);
    if (batch.guestId !== null) await tx.addGuestClaimCount(batch.guestId, accepted.length);
    return next;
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

  /**
   * Depois de "desfazer reset" as projecoes estao defasadas (`rebuild_pending`): reconstroi por replay sob
   * FOR UPDATE antes de ler (ADR-0007). A leitura barata fora da transacao evita travar o caminho normal.
   */
  private async rebuildIfPending(userId: string, now: Date): Promise<void> {
    if (!(await this.deps.store.resetState(userId)).rebuildPending) return;
    await this.deps.store.transaction(async (tx) => {
      const state = await tx.lockState(userId, DEFAULT_DAILY_GOAL_XP);
      // Revalida com a linha travada: outro pedido pode ter reconstruido enquanto esperavamos.
      if ((await tx.getResetState(userId)).rebuildPending) {
        await rebuildUserProjections(tx, this.ctx, userId, state, now);
      }
    });
  }

  /** `progress_epoch` atual (para `GET /v1/auth/me`). */
  async progressEpoch(userId: string): Promise<number> {
    return (await this.deps.store.resetState(userId)).progressEpoch;
  }

  /** `GET /v1/progress`: estado completo. O "hoje" vem de `tz` (padrao: fuso do perfil). */
  async getProgress(
    user: AuthUser,
    query: { tz?: string | undefined; days: number },
  ): Promise<ProgressResponse> {
    const now = this.now();
    await this.rebuildIfPending(user.id, now);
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
        progressEpoch: base?.progressEpoch ?? 0,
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
