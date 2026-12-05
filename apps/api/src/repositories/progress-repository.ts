import oracledb, { type Connection } from 'oracledb';
import { hexToUuid, uuidToBuffer } from '../auth/ids.js';
import { isUniqueViolation, isUniqueViolationMessage } from '../db/errors.js';
import type { Database } from '../db/oracle.js';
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

const ts = (d: Date) => ({ val: d, type: oracledb.DB_TYPE_TIMESTAMP_TZ });
const DATE_FMT = `'YYYY-MM-DD'`;

/** Placeholders `:p0,:p1,...` (nomes gerados aqui; os valores vao sempre como bind). */
function inList(
  prefix: string,
  values: readonly unknown[],
): { sql: string; binds: Record<string, unknown> } {
  const binds: Record<string, unknown> = {};
  const names = values.map((v, i) => {
    binds[`${prefix}${i}`] = v;
    return `:${prefix}${i}`;
  });
  return { sql: names.join(', '), binds };
}

const dateList = (dates: readonly string[]) => ({
  sql: dates.map((_, i) => `TO_DATE(:d${i}, ${DATE_FMT})`).join(', '),
  binds: inList('d', dates).binds,
});

interface StateRow {
  XP_TOTAL: number;
  STREAK_CURRENT: number;
  STREAK_BEST: number;
  STREAK_LAST_DATE: string | null;
  DAILY_GOAL_XP: number;
  RULES_VERSION: number;
  STATE_VERSION: number;
}

const STATE_COLUMNS = `XP_TOTAL, STREAK_CURRENT, STREAK_BEST, TO_CHAR(STREAK_LAST_DATE, ${DATE_FMT}) AS STREAK_LAST_DATE,
       DAILY_GOAL_XP, RULES_VERSION, STATE_VERSION`;

const toState = (r: StateRow): ProgressStateRow => ({
  xpTotal: r.XP_TOTAL,
  streakCurrent: r.STREAK_CURRENT,
  streakBest: r.STREAK_BEST,
  streakLastDate: r.STREAK_LAST_DATE,
  dailyGoalXp: r.DAILY_GOAL_XP,
  rulesVersion: r.RULES_VERSION,
  stateVersion: r.STATE_VERSION,
});

interface ActivityDbRow {
  D: string;
  XP: number;
  LESSONS_COMPLETED: number;
  GOAL_XP: number;
  GOAL_MET: number;
  COUNTS_FOR_STREAK: number;
}

const ACTIVITY_COLUMNS = `TO_CHAR(LOCAL_DATE, ${DATE_FMT}) AS D, XP, LESSONS_COMPLETED, GOAL_XP, GOAL_MET, COUNTS_FOR_STREAK`;

const toActivity = (r: ActivityDbRow): DailyActivityRow => ({
  date: r.D,
  xp: r.XP,
  lessonsCompleted: r.LESSONS_COMPLETED,
  goalXp: r.GOAL_XP,
  goalMet: r.GOAL_MET === 1,
  countsForStreak: r.COUNTS_FOR_STREAK === 1,
});

interface EventDbRow {
  ID: string;
  DEVICE_ID: string;
  CLIENT_SEQ: number;
  SERVER_SEQ: number;
  EFFECTIVE_TS: Date;
  D: string;
  LATE: number;
  PAYLOAD: string;
}

const EVENT_COLUMNS = `RAWTOHEX(ID) AS ID, RAWTOHEX(DEVICE_ID) AS DEVICE_ID, CLIENT_SEQ, SERVER_SEQ, EFFECTIVE_TS,
       TO_CHAR(LOCAL_DATE, ${DATE_FMT}) AS D, LATE, PAYLOAD`;

function toLessonEvent(r: EventDbRow): StoredLessonEvent {
  const p = JSON.parse(r.PAYLOAD) as {
    lessonId: string;
    exercisesTotal: number;
    exercisesCorrect: number;
    durationSeconds: number;
  };
  return {
    eventId: hexToUuid(r.ID),
    lessonId: p.lessonId,
    late: r.LATE === 1,
    durationSeconds: p.durationSeconds,
    effectiveTs: r.EFFECTIVE_TS.toISOString(),
    deviceId: hexToUuid(r.DEVICE_ID),
    clientSeq: r.CLIENT_SEQ,
    serverSeq: r.SERVER_SEQ,
    localDate: r.D,
    exercisesTotal: p.exercisesTotal,
    exercisesCorrect: p.exercisesCorrect,
  };
}

interface CardDbRow {
  CARD_ID: string;
  EASINESS: number;
  INTERVAL_DAYS: number;
  REPETITIONS: number;
  DUE_AT: Date;
  LAST_REVIEWED_AT: Date | null;
}

const CARD_COLUMNS = `CARD_ID, EASINESS, INTERVAL_DAYS, REPETITIONS, DUE_AT, LAST_REVIEWED_AT`;

const toCard = (r: CardDbRow): ReviewCardRow => ({
  cardId: r.CARD_ID,
  easiness: r.EASINESS,
  intervalDays: r.INTERVAL_DAYS,
  repetitions: r.REPETITIONS,
  dueAt: r.DUE_AT,
  lastReviewedAt: r.LAST_REVIEWED_AT,
});

const MAX_PAYLOAD_BYTES = 4000;

interface BatchErrorLike {
  errorNum?: number | undefined;
  message?: string | undefined;
  offset?: number | undefined;
}

/**
 * No node-oracledb 6.x thin os itens de `batchErrors` podem vir sem `errorNum` (so `message` e `offset`);
 * o numero sai do texto `ORA-NNNNN`. Corrida na PK (ORA-00001 citando PK_PROGRESS_EVENTS) vira indice
 * duplicado; qualquer outro erro lanca com o codigo real (sem a mensagem, que pode citar dados).
 */
export function duplicateIndexesFromBatchErrors(errors: readonly BatchErrorLike[]): number[] {
  const out: number[] = [];
  for (const e of errors) {
    const message = e.message ?? '';
    const num = e.errorNum ?? Number(/^ORA-(\d{5})/.exec(message)?.[1]);
    if (num === 1 && isUniqueViolationMessage(message, 'PK_PROGRESS_EVENTS')) {
      if (e.offset === undefined) throw new Error('falha ao gravar evento (offset ausente)');
      out.push(e.offset);
    } else {
      const code = Number.isFinite(num)
        ? `ORA-${String(num).padStart(5, '0')}`
        : 'erro desconhecido';
      throw new Error(`falha ao gravar evento (${code})`);
    }
  }
  return out;
}

function createTx(conn: Connection): ProgressTx {
  return {
    async lockState(userId, defaultGoalXp) {
      const select = () =>
        conn.execute<StateRow>(
          `SELECT ${STATE_COLUMNS} FROM USER_PROGRESS_STATE WHERE USER_ID = :userId FOR UPDATE`,
          { userId: uuidToBuffer(userId) },
        );
      const first = (await select()).rows?.[0];
      if (first) return toState(first);
      try {
        await conn.execute(
          `INSERT INTO USER_PROGRESS_STATE (USER_ID, DAILY_GOAL_XP) VALUES (:userId, :goal)`,
          { userId: uuidToBuffer(userId), goal: defaultGoalXp },
        );
      } catch (err) {
        // Corrida com outro sync que criou a linha agora: o SELECT FOR UPDATE espera e a le.
        if (!isUniqueViolation(err, 'PK_USER_PROGRESS_STATE')) throw err;
      }
      const row = (await select()).rows?.[0];
      if (!row) throw new Error('USER_PROGRESS_STATE ausente apos criacao');
      return toState(row);
    },

    async findEvents(ids) {
      const out = new Map<string, ExistingEvent>();
      if (ids.length === 0) return out;
      const { sql, binds } = inList('i', ids.map(uuidToBuffer));
      const r = await conn.execute<{ ID: string; USER_ID: string; PAYLOAD_HASH: string }>(
        `SELECT RAWTOHEX(ID) AS ID, RAWTOHEX(USER_ID) AS USER_ID, RAWTOHEX(PAYLOAD_HASH) AS PAYLOAD_HASH
           FROM PROGRESS_EVENTS WHERE ID IN (${sql})`,
        binds as never,
      );
      for (const row of r.rows ?? []) {
        out.set(hexToUuid(row.ID), {
          userId: hexToUuid(row.USER_ID),
          payloadHash: row.PAYLOAD_HASH.toLowerCase(),
        });
      }
      return out;
    },

    async findDevice(userId, deviceId): Promise<DeviceRow | null> {
      const r = await conn.execute<{
        LAST_EFFECTIVE_TS: Date | null;
        LAST_CLIENT_SEQ: number | null;
      }>(
        `SELECT LAST_EFFECTIVE_TS, LAST_CLIENT_SEQ FROM SYNC_DEVICES WHERE USER_ID = :userId AND DEVICE_ID = :deviceId`,
        { userId: uuidToBuffer(userId), deviceId: uuidToBuffer(deviceId) },
      );
      const row = r.rows?.[0];
      return row
        ? { lastEffectiveTs: row.LAST_EFFECTIVE_TS, lastClientSeq: row.LAST_CLIENT_SEQ }
        : null;
    },

    async findGuestClaim(guestId) {
      const r = await conn.execute<{ USER_ID: string; CLAIMED_AT: Date }>(
        `SELECT RAWTOHEX(USER_ID) AS USER_ID, CLAIMED_AT FROM GUEST_CLAIMS WHERE GUEST_ID = :guestId`,
        { guestId: uuidToBuffer(guestId) },
      );
      const row = r.rows?.[0];
      return row ? { userId: hexToUuid(row.USER_ID), claimedAt: row.CLAIMED_AT } : null;
    },

    async countGuestClaims(userId) {
      const r = await conn.execute<{ N: number }>(
        `SELECT COUNT(1) AS N FROM GUEST_CLAIMS WHERE USER_ID = :userId`,
        { userId: uuidToBuffer(userId) },
      );
      return r.rows?.[0]?.N ?? 0;
    },

    async countEventsReceivedSince(userId, since) {
      const r = await conn.execute<{ N: number }>(
        `SELECT COUNT(1) AS N FROM PROGRESS_EVENTS WHERE USER_ID = :userId AND RECEIVED_AT >= :since`,
        { userId: uuidToBuffer(userId), since: ts(since) },
      );
      return r.rows?.[0]?.N ?? 0;
    },

    async insertGuestClaim(guestId, userId, now) {
      try {
        await conn.execute(
          `INSERT INTO GUEST_CLAIMS (GUEST_ID, USER_ID, CLAIMED_AT, EVENT_COUNT) VALUES (:guestId, :userId, :now, 0)`,
          { guestId: uuidToBuffer(guestId), userId: uuidToBuffer(userId), now: ts(now) },
        );
        return true;
      } catch (err) {
        if (isUniqueViolation(err, 'PK_GUEST_CLAIMS')) return false;
        throw err;
      }
    },

    async addGuestClaimCount(guestId, count) {
      await conn.execute(
        `UPDATE GUEST_CLAIMS SET EVENT_COUNT = EVENT_COUNT + :n WHERE GUEST_ID = :guestId`,
        { n: count, guestId: uuidToBuffer(guestId) },
      );
    },

    async insertEvents(rows: NewEventRow[]) {
      const duplicateIndexes: number[] = [];
      if (rows.length === 0) return { duplicateIndexes };
      const result = await conn.executeMany(
        `INSERT INTO PROGRESS_EVENTS (ID, USER_ID, DEVICE_ID, CLIENT_SEQ, EVENT_TYPE, SCHEMA_VERSION, CONTENT_VERSION,
                SUBJECT_KEY, PAYLOAD, PAYLOAD_HASH, CLIENT_TS, EFFECTIVE_TS, RECEIVED_AT, CLIENT_TZ, LOCAL_DATE, LATE, GUEST_ID)
         VALUES (:id, :userId, :deviceId, :clientSeq, :type, :schemaVersion, :contentVersion,
                :subjectKey, :payload, :payloadHash, :clientTs, :effectiveTs, :receivedAt, :clientTz,
                TO_DATE(:localDate, ${DATE_FMT}), :late, :guestId)`,
        rows.map((r) => {
          if (Buffer.byteLength(r.payloadJson, 'utf8') > MAX_PAYLOAD_BYTES) {
            throw new Error('payload acima do limite da coluna');
          }
          return {
            id: uuidToBuffer(r.id),
            userId: uuidToBuffer(r.userId),
            deviceId: uuidToBuffer(r.deviceId),
            clientSeq: r.clientSeq,
            type: r.type,
            schemaVersion: r.schemaVersion,
            contentVersion: r.contentVersion,
            subjectKey: r.subjectKey,
            payload: r.payloadJson,
            payloadHash: Buffer.from(r.payloadHash, 'hex'),
            clientTs: r.clientTs,
            effectiveTs: r.effectiveTs,
            receivedAt: r.receivedAt,
            clientTz: r.clientTz,
            localDate: r.localDate,
            late: r.late ? 1 : 0,
            guestId: r.guestId === null ? null : uuidToBuffer(r.guestId),
          };
        }),
        {
          batchErrors: true,
          bindDefs: {
            id: { type: oracledb.DB_TYPE_RAW, maxSize: 16 },
            userId: { type: oracledb.DB_TYPE_RAW, maxSize: 16 },
            deviceId: { type: oracledb.DB_TYPE_RAW, maxSize: 16 },
            clientSeq: { type: oracledb.NUMBER },
            type: { type: oracledb.STRING, maxSize: 64 },
            schemaVersion: { type: oracledb.NUMBER },
            contentVersion: { type: oracledb.STRING, maxSize: 64 },
            subjectKey: { type: oracledb.STRING, maxSize: 64 },
            payload: { type: oracledb.STRING, maxSize: MAX_PAYLOAD_BYTES },
            payloadHash: { type: oracledb.DB_TYPE_RAW, maxSize: 32 },
            clientTs: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
            effectiveTs: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
            receivedAt: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
            clientTz: { type: oracledb.STRING, maxSize: 64 },
            localDate: { type: oracledb.STRING, maxSize: 10 },
            late: { type: oracledb.NUMBER },
            guestId: { type: oracledb.DB_TYPE_RAW, maxSize: 16 },
          },
        },
      );
      duplicateIndexes.push(...duplicateIndexesFromBatchErrors(result.batchErrors ?? []));
      return { duplicateIndexes };
    },

    async lessonEventsForDays(userId, dates) {
      if (dates.length === 0) return [];
      const d = dateList(dates);
      const r = await conn.execute<EventDbRow>(
        `SELECT ${EVENT_COLUMNS} FROM PROGRESS_EVENTS
          WHERE USER_ID = :userId AND EVENT_TYPE = 'lesson.completed' AND LOCAL_DATE IN (${d.sql})`,
        { userId: uuidToBuffer(userId), ...d.binds } as never,
      );
      return (r.rows ?? []).map(toLessonEvent);
    },

    async lessonProgress(userId, lessonIds) {
      if (lessonIds.length === 0) return [];
      const { sql, binds } = inList('k', lessonIds);
      const r = await conn.execute<{
        LESSON_ID: string;
        COMPLETIONS: number;
        BEST_SCORE: number | null;
        FIRST_COMPLETED_AT: Date | null;
        LAST_COMPLETED_AT: Date | null;
      }>(
        `SELECT LESSON_ID, COMPLETIONS, BEST_SCORE, FIRST_COMPLETED_AT, LAST_COMPLETED_AT
           FROM LESSON_PROGRESS WHERE USER_ID = :userId AND LESSON_ID IN (${sql})`,
        { userId: uuidToBuffer(userId), ...binds } as never,
      );
      return (r.rows ?? []).map((row): LessonProgressRow => ({
        lessonId: row.LESSON_ID,
        completions: row.COMPLETIONS,
        bestScore: row.BEST_SCORE,
        firstCompletedAt: row.FIRST_COMPLETED_AT,
        lastCompletedAt: row.LAST_COMPLETED_AT,
      }));
    },

    async reviewCards(userId, cardIds) {
      if (cardIds.length === 0) return [];
      const { sql, binds } = inList('k', cardIds);
      const r = await conn.execute<CardDbRow>(
        `SELECT ${CARD_COLUMNS} FROM REVIEW_CARDS WHERE USER_ID = :userId AND CARD_ID IN (${sql})`,
        { userId: uuidToBuffer(userId), ...binds } as never,
      );
      return (r.rows ?? []).map(toCard);
    },

    async reviewEventsForCards(userId, cardIds): Promise<StoredReviewEvent[]> {
      if (cardIds.length === 0) return [];
      const { sql, binds } = inList('k', cardIds);
      // Usa IX_PROGRESS_EVENTS_USER_SUBJ (USER_ID, SUBJECT_KEY, EFFECTIVE_TS): so os cartoes pedidos.
      const r = await conn.execute<EventDbRow>(
        `SELECT ${EVENT_COLUMNS} FROM PROGRESS_EVENTS
          WHERE USER_ID = :userId AND SUBJECT_KEY IN (${sql}) AND EVENT_TYPE = 'review.graded'`,
        { userId: uuidToBuffer(userId), ...binds } as never,
      );
      return (r.rows ?? []).map((row) => ({
        cardId: (JSON.parse(row.PAYLOAD) as { cardId: string }).cardId,
        grade: (JSON.parse(row.PAYLOAD) as { grade: number }).grade,
        effectiveTs: row.EFFECTIVE_TS.toISOString(),
        deviceId: hexToUuid(row.DEVICE_ID),
        clientSeq: row.CLIENT_SEQ,
        serverSeq: row.SERVER_SEQ,
      }));
    },

    async upsertReviewCards(userId, rows) {
      if (rows.length === 0) return;
      await conn.executeMany(
        `MERGE INTO REVIEW_CARDS t
         USING (SELECT :userId AS USER_ID, :cardId AS CARD_ID FROM DUAL) s
            ON (t.USER_ID = s.USER_ID AND t.CARD_ID = s.CARD_ID)
          WHEN MATCHED THEN UPDATE SET t.EASINESS = :easiness, t.INTERVAL_DAYS = :intervalDays,
               t.REPETITIONS = :repetitions, t.DUE_AT = :dueAt, t.LAST_REVIEWED_AT = :lastReviewedAt
          WHEN NOT MATCHED THEN INSERT (USER_ID, CARD_ID, EASINESS, INTERVAL_DAYS, REPETITIONS, DUE_AT, LAST_REVIEWED_AT)
               VALUES (s.USER_ID, s.CARD_ID, :easiness, :intervalDays, :repetitions, :dueAt, :lastReviewedAt)`,
        rows.map((r) => ({
          userId: uuidToBuffer(userId),
          cardId: r.cardId,
          easiness: r.easiness,
          intervalDays: r.intervalDays,
          repetitions: r.repetitions,
          dueAt: r.dueAt,
          lastReviewedAt: r.lastReviewedAt,
        })),
        {
          bindDefs: {
            userId: { type: oracledb.DB_TYPE_RAW, maxSize: 16 },
            cardId: { type: oracledb.STRING, maxSize: 64 },
            easiness: { type: oracledb.NUMBER },
            intervalDays: { type: oracledb.NUMBER },
            repetitions: { type: oracledb.NUMBER },
            dueAt: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
            lastReviewedAt: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
          },
        },
      );
    },

    async goalEvents(userId, fromDate): Promise<StoredGoalEvent[]> {
      const base = `SELECT ${EVENT_COLUMNS} FROM PROGRESS_EVENTS
          WHERE USER_ID = :userId AND SUBJECT_KEY = 'daily_goal' AND EVENT_TYPE = 'daily_goal.set'`;
      const binds = { userId: uuidToBuffer(userId), fromDate };
      // Ordem canonica ao contrario: (EFFECTIVE_TS, DEVICE_ID, CLIENT_SEQ, SERVER_SEQ). DEVICE_ID em RAW
      // ordena igual ao UUID em texto minusculo.
      const window = await conn.execute<EventDbRow>(
        `${base} AND LOCAL_DATE >= TO_DATE(:fromDate, ${DATE_FMT})`,
        binds,
      );
      const before = await conn.execute<EventDbRow>(
        `${base} AND LOCAL_DATE < TO_DATE(:fromDate, ${DATE_FMT})
          ORDER BY EFFECTIVE_TS DESC, DEVICE_ID DESC, CLIENT_SEQ DESC, SERVER_SEQ DESC
          FETCH FIRST 1 ROWS ONLY`,
        binds,
      );
      return [...(before.rows ?? []), ...(window.rows ?? [])].map((row) => ({
        effectiveTs: row.EFFECTIVE_TS.toISOString(),
        deviceId: hexToUuid(row.DEVICE_ID),
        clientSeq: row.CLIENT_SEQ,
        serverSeq: row.SERVER_SEQ,
        localDate: row.D,
        goalXp: (JSON.parse(row.PAYLOAD) as { goalXp: number }).goalXp,
      }));
    },

    async dailyActivity(userId, dates) {
      if (dates.length === 0) return [];
      const d = dateList(dates);
      const r = await conn.execute<ActivityDbRow>(
        `SELECT ${ACTIVITY_COLUMNS} FROM DAILY_ACTIVITY WHERE USER_ID = :userId AND LOCAL_DATE IN (${d.sql})`,
        { userId: uuidToBuffer(userId), ...d.binds } as never,
      );
      return (r.rows ?? []).map(toActivity);
    },

    async dailyActivitySince(userId, fromDate) {
      const r = await conn.execute<ActivityDbRow>(
        `SELECT ${ACTIVITY_COLUMNS} FROM DAILY_ACTIVITY
          WHERE USER_ID = :userId AND LOCAL_DATE >= TO_DATE(:fromDate, ${DATE_FMT}) ORDER BY LOCAL_DATE`,
        { userId: uuidToBuffer(userId), fromDate },
      );
      return (r.rows ?? []).map(toActivity);
    },

    async upsertDailyActivity(userId, rows) {
      if (rows.length === 0) return;
      await conn.executeMany(
        `MERGE INTO DAILY_ACTIVITY d
         USING (SELECT :userId AS USER_ID, TO_DATE(:localDate, ${DATE_FMT}) AS LOCAL_DATE, :xp AS XP,
                       :lessons AS LESSONS_COMPLETED, :goalXp AS GOAL_XP, :goalMet AS GOAL_MET,
                       :streak AS COUNTS_FOR_STREAK FROM DUAL) s
            ON (d.USER_ID = s.USER_ID AND d.LOCAL_DATE = s.LOCAL_DATE)
          WHEN MATCHED THEN UPDATE SET d.XP = s.XP, d.LESSONS_COMPLETED = s.LESSONS_COMPLETED,
               d.GOAL_XP = s.GOAL_XP, d.GOAL_MET = s.GOAL_MET, d.COUNTS_FOR_STREAK = s.COUNTS_FOR_STREAK
          WHEN NOT MATCHED THEN INSERT (USER_ID, LOCAL_DATE, XP, LESSONS_COMPLETED, GOAL_XP, GOAL_MET, COUNTS_FOR_STREAK)
               VALUES (s.USER_ID, s.LOCAL_DATE, s.XP, s.LESSONS_COMPLETED, s.GOAL_XP, s.GOAL_MET, s.COUNTS_FOR_STREAK)`,
        rows.map((r) => ({
          userId: uuidToBuffer(userId),
          localDate: r.date,
          xp: r.xp,
          lessons: r.lessonsCompleted,
          goalXp: r.goalXp,
          goalMet: r.goalMet ? 1 : 0,
          streak: r.countsForStreak ? 1 : 0,
        })),
        {
          bindDefs: {
            userId: { type: oracledb.DB_TYPE_RAW, maxSize: 16 },
            localDate: { type: oracledb.STRING, maxSize: 10 },
            xp: { type: oracledb.NUMBER },
            lessons: { type: oracledb.NUMBER },
            goalXp: { type: oracledb.NUMBER },
            goalMet: { type: oracledb.NUMBER },
            streak: { type: oracledb.NUMBER },
          },
        },
      );
    },

    async streakDays(userId) {
      const r = await conn.execute<{ D: string }>(
        `SELECT TO_CHAR(LOCAL_DATE, ${DATE_FMT}) AS D FROM DAILY_ACTIVITY
          WHERE USER_ID = :userId AND COUNTS_FOR_STREAK = 1 ORDER BY LOCAL_DATE`,
        { userId: uuidToBuffer(userId) },
      );
      return (r.rows ?? []).map((row) => row.D);
    },

    async upsertLessonProgress(userId, rows: LessonProgressRow[]) {
      if (rows.length === 0) return;
      await conn.executeMany(
        `MERGE INTO LESSON_PROGRESS t
         USING (SELECT :userId AS USER_ID, :lessonId AS LESSON_ID, :completions AS COMPLETIONS,
                       :bestScore AS BEST_SCORE, :first AS FIRST_COMPLETED_AT, :last AS LAST_COMPLETED_AT FROM DUAL) s
            ON (t.USER_ID = s.USER_ID AND t.LESSON_ID = s.LESSON_ID)
          WHEN MATCHED THEN UPDATE SET t.COMPLETIONS = s.COMPLETIONS, t.BEST_SCORE = s.BEST_SCORE,
               t.FIRST_COMPLETED_AT = s.FIRST_COMPLETED_AT, t.LAST_COMPLETED_AT = s.LAST_COMPLETED_AT
          WHEN NOT MATCHED THEN INSERT (USER_ID, LESSON_ID, COMPLETIONS, BEST_SCORE, FIRST_COMPLETED_AT, LAST_COMPLETED_AT)
               VALUES (s.USER_ID, s.LESSON_ID, s.COMPLETIONS, s.BEST_SCORE, s.FIRST_COMPLETED_AT, s.LAST_COMPLETED_AT)`,
        rows.map((r) => ({
          userId: uuidToBuffer(userId),
          lessonId: r.lessonId,
          completions: r.completions,
          bestScore: r.bestScore,
          first: r.firstCompletedAt,
          last: r.lastCompletedAt,
        })),
        {
          bindDefs: {
            userId: { type: oracledb.DB_TYPE_RAW, maxSize: 16 },
            lessonId: { type: oracledb.STRING, maxSize: 64 },
            completions: { type: oracledb.NUMBER },
            bestScore: { type: oracledb.NUMBER },
            first: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
            last: { type: oracledb.DB_TYPE_TIMESTAMP_TZ },
          },
        },
      );
    },

    async upsertDevice(userId, deviceId, lastEffectiveTs, lastClientSeq, now) {
      await conn.execute(
        `MERGE INTO SYNC_DEVICES t
         USING (SELECT :userId AS USER_ID, :deviceId AS DEVICE_ID FROM DUAL) s
            ON (t.USER_ID = s.USER_ID AND t.DEVICE_ID = s.DEVICE_ID)
          WHEN MATCHED THEN UPDATE SET t.LAST_SYNC_AT = :now, t.LAST_EFFECTIVE_TS = :eff, t.LAST_CLIENT_SEQ = :seq
          WHEN NOT MATCHED THEN INSERT (USER_ID, DEVICE_ID, FIRST_SEEN_AT, LAST_SYNC_AT, LAST_EFFECTIVE_TS, LAST_CLIENT_SEQ)
               VALUES (s.USER_ID, s.DEVICE_ID, :now, :now, :eff, :seq)`,
        {
          userId: uuidToBuffer(userId),
          deviceId: uuidToBuffer(deviceId),
          now: ts(now),
          eff: ts(lastEffectiveTs),
          seq: lastClientSeq,
        },
      );
    },

    async saveState(userId, s, now) {
      await conn.execute(
        `UPDATE USER_PROGRESS_STATE
            SET XP_TOTAL = :xp, STREAK_CURRENT = :cur, STREAK_BEST = :best,
                STREAK_LAST_DATE = TO_DATE(:last, ${DATE_FMT}), DAILY_GOAL_XP = :goal,
                RULES_VERSION = :rules, STATE_VERSION = :version, UPDATED_AT = :now
          WHERE USER_ID = :userId`,
        {
          xp: s.xpTotal,
          cur: s.streakCurrent,
          best: s.streakBest,
          last: { val: s.streakLastDate, type: oracledb.STRING },
          goal: s.dailyGoalXp,
          rules: s.rulesVersion,
          version: s.stateVersion,
          now: ts(now),
          userId: uuidToBuffer(userId),
        },
      );
    },

    async reviewDueCount(userId, now) {
      const r = await conn.execute<{ N: number }>(
        `SELECT COUNT(1) AS N FROM REVIEW_CARDS WHERE USER_ID = :userId AND DUE_AT <= :now`,
        { userId: uuidToBuffer(userId), now: ts(now) },
      );
      return r.rows?.[0]?.N ?? 0;
    },
  };
}

export function createOracleProgressStore(db: Database): ProgressStore {
  return {
    transaction: (fn) => db.withTransaction((conn) => fn(createTx(conn))),

    snapshot: (userId, historyFrom, now) =>
      db.withConnection(async (conn): Promise<ProgressSnapshot> => {
        const tx = createTx(conn);
        const id = uuidToBuffer(userId);
        // `FOR UPDATE` nao se aplica a leitura: este caminho nao trava ninguem.
        const state = await conn.execute<StateRow>(
          `SELECT ${STATE_COLUMNS} FROM USER_PROGRESS_STATE WHERE USER_ID = :id`,
          { id },
        );
        const lessons = await conn.execute<{
          LESSON_ID: string;
          COMPLETIONS: number;
          BEST_SCORE: number | null;
          FIRST_COMPLETED_AT: Date | null;
          LAST_COMPLETED_AT: Date | null;
        }>(
          `SELECT LESSON_ID, COMPLETIONS, BEST_SCORE, FIRST_COMPLETED_AT, LAST_COMPLETED_AT
             FROM LESSON_PROGRESS WHERE USER_ID = :id ORDER BY LESSON_ID`,
          { id },
        );
        const cards = await conn.execute<CardDbRow>(
          `SELECT ${CARD_COLUMNS}
             FROM REVIEW_CARDS WHERE USER_ID = :id ORDER BY DUE_AT FETCH FIRST 500 ROWS ONLY`,
          { id },
        );
        const stateRow = state.rows?.[0];
        return {
          state: stateRow ? toState(stateRow) : null,
          lessons: (lessons.rows ?? []).map((r) => ({
            lessonId: r.LESSON_ID,
            completions: r.COMPLETIONS,
            bestScore: r.BEST_SCORE,
            firstCompletedAt: r.FIRST_COMPLETED_AT,
            lastCompletedAt: r.LAST_COMPLETED_AT,
          })),
          history: await tx.dailyActivitySince(userId, historyFrom),
          reviewCards: (cards.rows ?? []).map(toCard),
          reviewDueCount: await tx.reviewDueCount(userId, now),
        };
      }),

    dueCards: (userId, now, limit) =>
      db.withConnection(async (conn) => {
        const id = uuidToBuffer(userId);
        // Faixa em IX_REVIEW_CARDS_USER_DUE (USER_ID, DUE_AT): ja sai ordenado por vencimento.
        const cards = await conn.execute<CardDbRow>(
          `SELECT ${CARD_COLUMNS} FROM REVIEW_CARDS
            WHERE USER_ID = :id AND DUE_AT <= :now ORDER BY DUE_AT, CARD_ID FETCH FIRST :n ROWS ONLY`,
          { id, now: ts(now), n: limit },
        );
        return {
          cards: (cards.rows ?? []).map(toCard),
          dueCount: await createTx(conn).reviewDueCount(userId, now),
        };
      }),
  };
}
