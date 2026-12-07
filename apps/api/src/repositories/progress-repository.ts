import type { Database, PoolClient } from '../db/postgres.js';
import type {
  ResetState,
  ReplayEvent,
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

/** uuid chega do banco em minusculas; o que vem de fora e normalizado antes de comparar ou ordenar. */
const uuid = (s: string): string => s.toLowerCase();

/** Ordem de bytes do `uuid` = ordem lexicografica do texto minusculo; a colacao C.UTF-8 ordena por code point. */
const byKey = <T>(rows: readonly T[], key: (r: T) => string): T[] => {
  const last = new Map<string, T>();
  for (const r of rows) last.set(key(r), r);
  return [...last.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, r]) => r);
};

interface StateRow {
  xp_total: number;
  streak_current: number;
  streak_best: number;
  streak_last_date: string | null;
  daily_goal_xp: number;
  rules_version: number;
  state_version: number;
  progress_epoch: number;
}

const STATE_COLUMNS = `xp_total, streak_current, streak_best, streak_last_date, daily_goal_xp, rules_version, state_version, progress_epoch`;

const toState = (r: StateRow): ProgressStateRow => ({
  xpTotal: r.xp_total,
  streakCurrent: r.streak_current,
  streakBest: r.streak_best,
  streakLastDate: r.streak_last_date,
  dailyGoalXp: r.daily_goal_xp,
  rulesVersion: r.rules_version,
  stateVersion: r.state_version,
  progressEpoch: r.progress_epoch,
});

interface ActivityDbRow {
  local_date: string;
  xp: number;
  lessons_completed: number;
  goal_xp: number;
  goal_met: boolean;
  counts_for_streak: boolean;
}

const ACTIVITY_COLUMNS = `local_date, xp, lessons_completed, goal_xp, goal_met, counts_for_streak`;

const toActivity = (r: ActivityDbRow): DailyActivityRow => ({
  date: r.local_date,
  xp: r.xp,
  lessonsCompleted: r.lessons_completed,
  goalXp: r.goal_xp,
  goalMet: r.goal_met,
  countsForStreak: r.counts_for_streak,
});

interface EventDbRow {
  id: string;
  device_id: string;
  client_seq: number;
  server_seq: number;
  effective_ts: Date;
  local_date: string;
  late: boolean;
  payload: string;
}

const EVENT_COLUMNS = `id, device_id, client_seq, server_seq, effective_ts, local_date, late, payload`;

function toLessonEvent(r: EventDbRow): StoredLessonEvent {
  const p = JSON.parse(r.payload) as {
    lessonId: string;
    exercisesTotal: number;
    exercisesCorrect: number;
    durationSeconds: number;
  };
  return {
    eventId: r.id,
    lessonId: p.lessonId,
    late: r.late,
    durationSeconds: p.durationSeconds,
    effectiveTs: r.effective_ts.toISOString(),
    deviceId: r.device_id,
    clientSeq: r.client_seq,
    serverSeq: r.server_seq,
    localDate: r.local_date,
    exercisesTotal: p.exercisesTotal,
    exercisesCorrect: p.exercisesCorrect,
  };
}

interface LessonDbRow {
  lesson_id: string;
  completions: number;
  best_score: number | null;
  first_completed_at: Date | null;
  last_completed_at: Date | null;
}

const LESSON_COLUMNS = `lesson_id, completions, best_score, first_completed_at, last_completed_at`;

const toLesson = (r: LessonDbRow): LessonProgressRow => ({
  lessonId: r.lesson_id,
  completions: r.completions,
  bestScore: r.best_score,
  firstCompletedAt: r.first_completed_at,
  lastCompletedAt: r.last_completed_at,
});

interface CardDbRow {
  card_id: string;
  easiness: number;
  interval_days: number;
  repetitions: number;
  due_at: Date;
  last_reviewed_at: Date | null;
}

const CARD_COLUMNS = `card_id, easiness, interval_days, repetitions, due_at, last_reviewed_at`;

const toCard = (r: CardDbRow): ReviewCardRow => ({
  cardId: r.card_id,
  easiness: r.easiness,
  intervalDays: r.interval_days,
  repetitions: r.repetitions,
  dueAt: r.due_at,
  lastReviewedAt: r.last_reviewed_at,
});

/** Mesmo limite do CHECK (`char_length(payload) <= 4000`): falha com erro claro em vez de 23514 generico. */
const MAX_PAYLOAD_CHARS = 4000;

interface ResetStateDbRow {
  progress_epoch: number;
  reset_cutoff: Date | null;
  rebuild_pending: boolean;
}

/** So as funcoes `sync_*` tocam nas tabelas de reset/arquivo: o `cifrai_app` nao tem GRANT nelas (ADR-0007). */
async function readResetState(conn: PoolClient, userId: string): Promise<ResetState> {
  const r = await conn.query<ResetStateDbRow>(
    `SELECT progress_epoch, reset_cutoff, rebuild_pending FROM sync_get_reset_state($1::uuid)`,
    [userId],
  );
  const row = r.rows[0];
  return row
    ? {
        progressEpoch: row.progress_epoch,
        resetCutoff: row.reset_cutoff,
        rebuildPending: row.rebuild_pending,
      }
    : { progressEpoch: 0, resetCutoff: null, rebuildPending: false };
}

function createTx(conn: PoolClient): ProgressTx {
  return {
    async lockState(userId, defaultGoalXp) {
      const select = () =>
        conn.query<StateRow>(
          `SELECT ${STATE_COLUMNS} FROM user_progress_state WHERE user_id = $1 FOR UPDATE`,
          [userId],
        );
      const first = (await select()).rows[0];
      if (first) return toState(first);
      // Corrida com outro sync que cria a linha agora: o INSERT espera o outro commit e nao faz nada;
      // o SELECT FOR UPDATE seguinte le a linha.
      await conn.query(
        `INSERT INTO user_progress_state (user_id, daily_goal_xp) VALUES ($1, $2)
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, defaultGoalXp],
      );
      const row = (await select()).rows[0];
      if (!row) throw new Error('user_progress_state ausente apos criacao');
      return toState(row);
    },

    async findEvents(ids) {
      const out = new Map<string, ExistingEvent>();
      if (ids.length === 0) return out;
      const r = await conn.query<{ id: string; user_id: string; payload_hash: Buffer }>(
        `SELECT id, user_id, payload_hash FROM progress_events WHERE id = ANY($1::uuid[])`,
        [ids.map(uuid)],
      );
      for (const row of r.rows) {
        out.set(row.id, { userId: row.user_id, payloadHash: row.payload_hash.toString('hex') });
      }
      return out;
    },

    async findDevice(userId, deviceId): Promise<DeviceRow | null> {
      const r = await conn.query<{
        last_effective_ts: Date | null;
        last_client_seq: number | null;
      }>(
        `SELECT last_effective_ts, last_client_seq FROM sync_devices WHERE user_id = $1 AND device_id = $2`,
        [userId, uuid(deviceId)],
      );
      const row = r.rows[0];
      return row
        ? { lastEffectiveTs: row.last_effective_ts, lastClientSeq: row.last_client_seq }
        : null;
    },

    async findGuestClaim(guestId) {
      const r = await conn.query<{ user_id: string; claimed_at: Date }>(
        `SELECT user_id, claimed_at FROM guest_claims WHERE guest_id = $1`,
        [uuid(guestId)],
      );
      const row = r.rows[0];
      return row ? { userId: row.user_id, claimedAt: row.claimed_at } : null;
    },

    async countGuestClaims(userId) {
      const r = await conn.query<{ n: number }>(
        `SELECT count(*) AS n FROM guest_claims WHERE user_id = $1`,
        [userId],
      );
      return r.rows[0]?.n ?? 0;
    },

    async countEventsReceivedSince(userId, since) {
      const r = await conn.query<{ n: number }>(
        `SELECT count(*) AS n FROM progress_events WHERE user_id = $1 AND received_at >= $2`,
        [userId, since],
      );
      return r.rows[0]?.n ?? 0;
    },

    async insertGuestClaim(guestId, userId, now) {
      const r = await conn.query(
        `INSERT INTO guest_claims (guest_id, user_id, claimed_at, event_count) VALUES ($1, $2, $3, 0)
         ON CONFLICT (guest_id) DO NOTHING`,
        [uuid(guestId), userId, now],
      );
      return r.rowCount === 1;
    },

    async addGuestClaimCount(guestId, count) {
      await conn.query(
        `UPDATE guest_claims SET event_count = event_count + $1 WHERE guest_id = $2`,
        [count, uuid(guestId)],
      );
    },

    async insertEvents(rows: NewEventRow[]) {
      const duplicateIndexes: number[] = [];
      if (rows.length === 0) return { duplicateIndexes };
      for (const r of rows) {
        if ([...r.payloadJson].length > MAX_PAYLOAD_CHARS) {
          throw new Error('payload acima do limite da coluna');
        }
      }
      // Uma unica instrucao; `WITH ORDINALITY ... ORDER BY` fixa a ordem de insercao (e do server_seq) na
      // ordem recebida. Id existente (do mesmo ou de outro usuario) nao insere nem altera o dono.
      const result = await conn.query<{ id: string }>(
        `INSERT INTO progress_events (id, user_id, device_id, client_seq, event_type, schema_version,
                content_version, subject_key, payload, payload_hash, client_ts, effective_ts, received_at,
                client_tz, local_date, late, guest_id)
         SELECT t.id, t.user_id, t.device_id, t.client_seq, t.event_type, t.schema_version, t.content_version,
                t.subject_key, t.payload, decode(t.payload_hash, 'hex'), t.client_ts, t.effective_ts,
                t.received_at, t.client_tz, t.local_date, t.late, t.guest_id
           FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::bigint[], $5::text[], $6::int[], $7::text[],
                       $8::text[], $9::text[], $10::text[], $11::timestamptz[], $12::timestamptz[],
                       $13::timestamptz[], $14::text[], $15::date[], $16::boolean[], $17::uuid[])
                WITH ORDINALITY AS t(id, user_id, device_id, client_seq, event_type, schema_version,
                       content_version, subject_key, payload, payload_hash, client_ts, effective_ts,
                       received_at, client_tz, local_date, late, guest_id, ord)
          ORDER BY t.ord
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          rows.map((r) => uuid(r.id)),
          rows.map((r) => uuid(r.userId)),
          rows.map((r) => uuid(r.deviceId)),
          rows.map((r) => r.clientSeq),
          rows.map((r) => r.type),
          rows.map((r) => r.schemaVersion),
          rows.map((r) => r.contentVersion),
          rows.map((r) => r.subjectKey),
          rows.map((r) => r.payloadJson),
          rows.map((r) => r.payloadHash),
          rows.map((r) => r.clientTs),
          rows.map((r) => r.effectiveTs),
          rows.map((r) => r.receivedAt),
          rows.map((r) => r.clientTz),
          rows.map((r) => r.localDate),
          rows.map((r) => r.late),
          rows.map((r) => (r.guestId === null ? null : uuid(r.guestId))),
        ],
      );
      const inserted = new Set(result.rows.map((r) => r.id));
      rows.forEach((r, i) => {
        if (!inserted.has(uuid(r.id))) duplicateIndexes.push(i);
      });
      return { duplicateIndexes };
    },

    async lessonEventsForDays(userId, dates) {
      if (dates.length === 0) return [];
      const r = await conn.query<EventDbRow>(
        `SELECT ${EVENT_COLUMNS} FROM progress_events
          WHERE user_id = $1 AND event_type = 'lesson.completed' AND local_date = ANY($2::date[])`,
        [userId, dates],
      );
      return r.rows.map(toLessonEvent);
    },

    async lessonProgress(userId, lessonIds) {
      if (lessonIds.length === 0) return [];
      const r = await conn.query<LessonDbRow>(
        `SELECT ${LESSON_COLUMNS} FROM lesson_progress WHERE user_id = $1 AND lesson_id = ANY($2::text[])`,
        [userId, lessonIds],
      );
      return r.rows.map(toLesson);
    },

    async reviewCards(userId, cardIds) {
      if (cardIds.length === 0) return [];
      const r = await conn.query<CardDbRow>(
        `SELECT ${CARD_COLUMNS} FROM review_cards WHERE user_id = $1 AND card_id = ANY($2::text[])`,
        [userId, cardIds],
      );
      return r.rows.map(toCard);
    },

    async reviewEventsForCards(userId, cardIds): Promise<StoredReviewEvent[]> {
      if (cardIds.length === 0) return [];
      // Usa ix_progress_events_user_subj (user_id, subject_key, effective_ts): so os cartoes pedidos.
      const r = await conn.query<EventDbRow>(
        `SELECT ${EVENT_COLUMNS} FROM progress_events
          WHERE user_id = $1 AND subject_key = ANY($2::text[]) AND event_type = 'review.graded'`,
        [userId, cardIds],
      );
      return r.rows.map((row) => {
        const p = JSON.parse(row.payload) as { cardId: string; grade: number };
        return {
          cardId: p.cardId,
          grade: p.grade,
          effectiveTs: row.effective_ts.toISOString(),
          deviceId: row.device_id,
          clientSeq: row.client_seq,
          serverSeq: row.server_seq,
        };
      });
    },

    async upsertReviewCards(userId, rows) {
      if (rows.length === 0) return;
      // Chaves ordenadas: dois lotes que se cruzam travam as linhas na mesma ordem (sem deadlock).
      const sorted = byKey(rows, (r) => r.cardId);
      await conn.query(
        `INSERT INTO review_cards (user_id, card_id, easiness, interval_days, repetitions, due_at, last_reviewed_at)
         SELECT $1::uuid, t.card_id, t.easiness, t.interval_days, t.repetitions, t.due_at, t.last_reviewed_at
           FROM unnest($2::text[], $3::numeric[], $4::int[], $5::int[], $6::timestamptz[], $7::timestamptz[])
                WITH ORDINALITY AS t(card_id, easiness, interval_days, repetitions, due_at, last_reviewed_at, ord)
          ORDER BY t.ord
         ON CONFLICT (user_id, card_id) DO UPDATE
            SET easiness = EXCLUDED.easiness, interval_days = EXCLUDED.interval_days,
                repetitions = EXCLUDED.repetitions, due_at = EXCLUDED.due_at,
                last_reviewed_at = EXCLUDED.last_reviewed_at`,
        [
          userId,
          sorted.map((r) => r.cardId),
          sorted.map((r) => r.easiness),
          sorted.map((r) => r.intervalDays),
          sorted.map((r) => r.repetitions),
          sorted.map((r) => r.dueAt),
          sorted.map((r) => r.lastReviewedAt),
        ],
      );
    },

    async goalEvents(userId, fromDate): Promise<StoredGoalEvent[]> {
      const base = `SELECT ${EVENT_COLUMNS} FROM progress_events
          WHERE user_id = $1 AND subject_key = 'daily_goal' AND event_type = 'daily_goal.set'`;
      const binds = [userId, fromDate];
      // Ordem canonica ao contrario: (effective_ts, device_id, client_seq, server_seq). A ordem bytewise do
      // `uuid` coincide com a do texto minusculo usado em memoria.
      const window = await conn.query<EventDbRow>(`${base} AND local_date >= $2::date`, binds);
      const before = await conn.query<EventDbRow>(
        `${base} AND local_date < $2::date
          ORDER BY effective_ts DESC, device_id DESC, client_seq DESC, server_seq DESC
          LIMIT 1`,
        binds,
      );
      return [...before.rows, ...window.rows].map((row) => ({
        effectiveTs: row.effective_ts.toISOString(),
        deviceId: row.device_id,
        clientSeq: row.client_seq,
        serverSeq: row.server_seq,
        localDate: row.local_date,
        goalXp: (JSON.parse(row.payload) as { goalXp: number }).goalXp,
      }));
    },

    async dailyActivity(userId, dates) {
      if (dates.length === 0) return [];
      const r = await conn.query<ActivityDbRow>(
        `SELECT ${ACTIVITY_COLUMNS} FROM daily_activity WHERE user_id = $1 AND local_date = ANY($2::date[])`,
        [userId, dates],
      );
      return r.rows.map(toActivity);
    },

    async dailyActivitySince(userId, fromDate) {
      const r = await conn.query<ActivityDbRow>(
        `SELECT ${ACTIVITY_COLUMNS} FROM daily_activity
          WHERE user_id = $1 AND local_date >= $2::date ORDER BY local_date`,
        [userId, fromDate],
      );
      return r.rows.map(toActivity);
    },

    async upsertDailyActivity(userId, rows) {
      if (rows.length === 0) return;
      const sorted = byKey(rows, (r) => r.date);
      await conn.query(
        `INSERT INTO daily_activity (user_id, local_date, xp, lessons_completed, goal_xp, goal_met, counts_for_streak)
         SELECT $1::uuid, t.local_date, t.xp, t.lessons_completed, t.goal_xp, t.goal_met, t.counts_for_streak
           FROM unnest($2::date[], $3::int[], $4::int[], $5::int[], $6::boolean[], $7::boolean[])
                WITH ORDINALITY AS t(local_date, xp, lessons_completed, goal_xp, goal_met, counts_for_streak, ord)
          ORDER BY t.ord
         ON CONFLICT (user_id, local_date) DO UPDATE
            SET xp = EXCLUDED.xp, lessons_completed = EXCLUDED.lessons_completed,
                goal_xp = EXCLUDED.goal_xp, goal_met = EXCLUDED.goal_met,
                counts_for_streak = EXCLUDED.counts_for_streak`,
        [
          userId,
          sorted.map((r) => r.date),
          sorted.map((r) => r.xp),
          sorted.map((r) => r.lessonsCompleted),
          sorted.map((r) => r.goalXp),
          sorted.map((r) => r.goalMet),
          sorted.map((r) => r.countsForStreak),
        ],
      );
    },

    async streakDays(userId) {
      const r = await conn.query<{ local_date: string }>(
        `SELECT local_date FROM daily_activity
          WHERE user_id = $1 AND counts_for_streak ORDER BY local_date`,
        [userId],
      );
      return r.rows.map((row) => row.local_date);
    },

    async upsertLessonProgress(userId, rows: LessonProgressRow[]) {
      if (rows.length === 0) return;
      const sorted = byKey(rows, (r) => r.lessonId);
      await conn.query(
        `INSERT INTO lesson_progress (user_id, lesson_id, completions, best_score, first_completed_at, last_completed_at)
         SELECT $1::uuid, t.lesson_id, t.completions, t.best_score, t.first_completed_at, t.last_completed_at
           FROM unnest($2::text[], $3::int[], $4::int[], $5::timestamptz[], $6::timestamptz[])
                WITH ORDINALITY AS t(lesson_id, completions, best_score, first_completed_at, last_completed_at, ord)
          ORDER BY t.ord
         ON CONFLICT (user_id, lesson_id) DO UPDATE
            SET completions = EXCLUDED.completions, best_score = EXCLUDED.best_score,
                first_completed_at = EXCLUDED.first_completed_at,
                last_completed_at = EXCLUDED.last_completed_at`,
        [
          userId,
          sorted.map((r) => r.lessonId),
          sorted.map((r) => r.completions),
          sorted.map((r) => r.bestScore),
          sorted.map((r) => r.firstCompletedAt),
          sorted.map((r) => r.lastCompletedAt),
        ],
      );
    },

    async upsertDevice(userId, deviceId, lastEffectiveTs, lastClientSeq, now) {
      await conn.query(
        `INSERT INTO sync_devices (user_id, device_id, first_seen_at, last_sync_at, last_effective_ts, last_client_seq)
         VALUES ($1, $2, $3, $3, $4, $5)
         ON CONFLICT (user_id, device_id) DO UPDATE
            SET last_sync_at = EXCLUDED.last_sync_at, last_effective_ts = EXCLUDED.last_effective_ts,
                last_client_seq = EXCLUDED.last_client_seq`,
        [userId, uuid(deviceId), now, lastEffectiveTs, lastClientSeq],
      );
    },

    async saveState(userId, s, now) {
      await conn.query(
        `UPDATE user_progress_state
            SET xp_total = $2, streak_current = $3, streak_best = $4, streak_last_date = $5::date,
                daily_goal_xp = $6, rules_version = $7, state_version = $8, updated_at = $9
          WHERE user_id = $1`,
        [
          userId,
          s.xpTotal,
          s.streakCurrent,
          s.streakBest,
          s.streakLastDate,
          s.dailyGoalXp,
          s.rulesVersion,
          s.stateVersion,
          now,
        ],
      );
    },

    getResetState: (userId) => readResetState(conn, userId),

    async archivedEventIds(userId, ids) {
      if (ids.length === 0) return new Set<string>();
      const r = await conn.query<{ id: string }>(
        `SELECT id FROM sync_archived_event_ids($1::uuid, $2::uuid[]) AS t(id)`,
        [userId, ids.map(uuid)],
      );
      return new Set(r.rows.map((row) => uuid(row.id)));
    },

    async archiveOrphans(rows: NewEventRow[]) {
      if (rows.length === 0) return 0;
      for (const r of rows) {
        if ([...r.payloadJson].length > MAX_PAYLOAD_CHARS) {
          throw new Error('payload acima do limite da coluna');
        }
      }
      // O hash vai em hexadecimal e vira bytea[] aqui, no SQL (o `pg` nao serializa Buffer dentro de array).
      const r = await conn.query<{ n: number }>(
        `SELECT sync_archive_orphan_events(
                  $1::uuid, $2::uuid[], $3::uuid[], $4::bigint[], $5::text[], $6::int[], $7::text[], $8::text[],
                  $9::text[],
                  ARRAY(SELECT decode(h.v, 'hex') FROM unnest($10::text[]) WITH ORDINALITY AS h(v, ord) ORDER BY h.ord),
                  $11::timestamptz[], $12::timestamptz[], $13::text[], $14::date[], $15::boolean[], $16::uuid[]
                ) AS n`,
        [
          rows[0]!.userId,
          rows.map((x) => uuid(x.id)),
          rows.map((x) => uuid(x.deviceId)),
          rows.map((x) => x.clientSeq),
          rows.map((x) => x.type),
          rows.map((x) => x.schemaVersion),
          rows.map((x) => x.contentVersion),
          rows.map((x) => x.subjectKey),
          rows.map((x) => x.payloadJson),
          rows.map((x) => x.payloadHash),
          rows.map((x) => x.clientTs),
          rows.map((x) => x.effectiveTs),
          rows.map((x) => x.clientTz),
          rows.map((x) => x.localDate),
          rows.map((x) => x.late),
          rows.map((x) => (x.guestId === null ? null : uuid(x.guestId))),
        ],
      );
      return Number(r.rows[0]?.n ?? 0);
    },

    async clearProjections(userId) {
      await conn.query(`DELETE FROM daily_activity WHERE user_id = $1`, [userId]);
      await conn.query(`DELETE FROM lesson_progress WHERE user_id = $1`, [userId]);
      await conn.query(`DELETE FROM review_cards WHERE user_id = $1`, [userId]);
    },

    async replayEvents(userId): Promise<ReplayEvent[]> {
      const r = await conn.query<EventDbRow & { subject_key: string; event_type: string }>(
        `SELECT ${EVENT_COLUMNS}, subject_key, event_type FROM progress_events
          WHERE user_id = $1 AND event_type IN ('lesson.completed', 'daily_goal.set', 'review.graded')
          ORDER BY server_seq`,
        [userId],
      );
      return r.rows.map((row) => ({
        row: {
          type: row.event_type,
          subjectKey: row.subject_key,
          localDate: row.local_date,
          effectiveTs: row.effective_ts,
          clientSeq: row.client_seq,
          deviceId: row.device_id,
        },
        event: { payload: JSON.parse(row.payload) as unknown },
      }));
    },

    async markRebuilt(userId) {
      await conn.query(
        `UPDATE user_progress_state SET rebuild_pending = false WHERE user_id = $1`,
        [userId],
      );
    },

    async reviewDueCount(userId, now) {
      const r = await conn.query<{ n: number }>(
        `SELECT count(*) AS n FROM review_cards WHERE user_id = $1 AND due_at <= $2`,
        [userId, now],
      );
      return r.rows[0]?.n ?? 0;
    },
  };
}

export function createPostgresProgressStore(db: Database): ProgressStore {
  return {
    transaction: (fn) => db.withTransaction((conn) => fn(createTx(conn))),

    snapshot: (userId, historyFrom, now) =>
      db.withConnection(async (conn): Promise<ProgressSnapshot> => {
        const tx = createTx(conn);
        // Leitura sem FOR UPDATE: este caminho nao trava ninguem.
        const state = await conn.query<StateRow>(
          `SELECT ${STATE_COLUMNS} FROM user_progress_state WHERE user_id = $1`,
          [userId],
        );
        const lessons = await conn.query<LessonDbRow>(
          `SELECT ${LESSON_COLUMNS} FROM lesson_progress WHERE user_id = $1 ORDER BY lesson_id`,
          [userId],
        );
        const cards = await conn.query<CardDbRow>(
          `SELECT ${CARD_COLUMNS} FROM review_cards WHERE user_id = $1 ORDER BY due_at, card_id LIMIT 500`,
          [userId],
        );
        const stateRow = state.rows[0];
        return {
          state: stateRow ? toState(stateRow) : null,
          lessons: lessons.rows.map(toLesson),
          history: await tx.dailyActivitySince(userId, historyFrom),
          reviewCards: cards.rows.map(toCard),
          reviewDueCount: await tx.reviewDueCount(userId, now),
        };
      }),

    resetState: (userId) => db.withConnection((conn) => readResetState(conn, userId)),

    dueCards: (userId, now, limit) =>
      db.withConnection(async (conn) => {
        // Faixa em ix_review_cards_user_due (user_id, due_at): ja sai ordenado por vencimento.
        const cards = await conn.query<CardDbRow>(
          `SELECT ${CARD_COLUMNS} FROM review_cards
            WHERE user_id = $1 AND due_at <= $2 ORDER BY due_at, card_id LIMIT $3`,
          [userId, now, limit],
        );
        return {
          cards: cards.rows.map(toCard),
          dueCount: await createTx(conn).reviewDueCount(userId, now),
        };
      }),
  };
}
