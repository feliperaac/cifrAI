import type { CardGradeEvent, DayLessonEvent, GoalEventRecord } from '@cifrai/shared';

/** Todos os ids (evento, aparelho, convidado, usuario) circulam como UUID minusculo com hifens. */
export interface ProgressStateRow {
  xpTotal: number;
  streakCurrent: number;
  streakBest: number;
  streakLastDate: string | null;
  dailyGoalXp: number;
  rulesVersion: number;
  stateVersion: number;
}

export interface ExistingEvent {
  userId: string;
  /** SHA-256 em hexadecimal minusculo. */
  payloadHash: string;
}

export interface GuestClaimRow {
  userId: string;
  claimedAt: Date;
}

export interface DeviceRow {
  lastEffectiveTs: Date | null;
  lastClientSeq: number | null;
}

export interface NewEventRow {
  id: string;
  userId: string;
  deviceId: string;
  clientSeq: number;
  type: string;
  schemaVersion: number;
  contentVersion: string;
  subjectKey: string;
  payloadJson: string;
  payloadHash: string;
  clientTs: Date;
  effectiveTs: Date;
  receivedAt: Date;
  clientTz: string;
  localDate: string;
  late: boolean;
  guestId: string | null;
}

/** Lição concluída lida do log, com os fatos do payload. */
export interface StoredLessonEvent extends DayLessonEvent {
  localDate: string;
  exercisesTotal: number;
  exercisesCorrect: number;
}

export type StoredGoalEvent = GoalEventRecord;

export interface DailyActivityRow {
  date: string;
  xp: number;
  lessonsCompleted: number;
  goalXp: number;
  goalMet: boolean;
  countsForStreak: boolean;
}

export interface LessonProgressRow {
  lessonId: string;
  completions: number;
  bestScore: number | null;
  firstCompletedAt: Date | null;
  lastCompletedAt: Date | null;
}

export interface ReviewCardRow {
  cardId: string;
  easiness: number;
  intervalDays: number;
  repetitions: number;
  dueAt: Date;
  lastReviewedAt: Date | null;
}

/** Nota de revisao lida do log (so os eventos de UM cartao), com a chave da ordem canonica. */
export interface StoredReviewEvent extends CardGradeEvent {
  cardId: string;
}

export interface InsertEventsResult {
  /** Indices (em `rows`) das linhas recusadas por unicidade (corrida na PK). */
  duplicateIndexes: number[];
}

/** Operações dentro de UMA transação; a implementação PostgreSQL roda após `SELECT ... FOR UPDATE`. */
export interface ProgressTx {
  /** Trava a linha de estado do usuario (serializa syncs concorrentes) e a cria se faltar. */
  lockState(userId: string, defaultGoalXp: number): Promise<ProgressStateRow>;
  findEvents(ids: string[]): Promise<Map<string, ExistingEvent>>;
  findDevice(userId: string, deviceId: string): Promise<DeviceRow | null>;
  findGuestClaim(guestId: string): Promise<GuestClaimRow | null>;
  /** Quantos guestIds este usuario ja vinculou (teto por usuario, F1-22). */
  countGuestClaims(userId: string): Promise<number>;
  /** Eventos gravados para o usuario com `received_at >= since` (cota diaria, F1-22). */
  countEventsReceivedSince(userId: string, since: Date): Promise<number>;
  /** false se o guestId ja estava vinculado (corrida entre usuarios). */
  insertGuestClaim(guestId: string, userId: string, now: Date): Promise<boolean>;
  addGuestClaimCount(guestId: string, count: number): Promise<void>;
  insertEvents(rows: NewEventRow[]): Promise<InsertEventsResult>;
  lessonEventsForDays(userId: string, dates: string[]): Promise<StoredLessonEvent[]>;
  /** Projecao atual das licoes (chave primaria): base para somar so os eventos novos. */
  lessonProgress(userId: string, lessonIds: string[]): Promise<LessonProgressRow[]>;
  /**
   * Metas com `localDate >= fromDate` mais a ULTIMA meta (ordem canonica) anterior a `fromDate`: o
   * suficiente para `goalForDay` em qualquer dia >= fromDate e para `currentGoal`, sem reler o historico.
   */
  goalEvents(userId: string, fromDate: string): Promise<StoredGoalEvent[]>;
  /** Projecao atual dos cartoes pedidos (chave primaria). */
  reviewCards(userId: string, cardIds: string[]): Promise<ReviewCardRow[]>;
  /**
   * `review.graded` do log SO dos cartoes pedidos (indice por `SUBJECT_KEY`), inclusive os recem-inseridos
   * nesta transacao e os `LATE`. Nao le o historico do usuario inteiro. Ordem livre: o chamador ordena.
   */
  reviewEventsForCards(userId: string, cardIds: string[]): Promise<StoredReviewEvent[]>;
  upsertReviewCards(userId: string, rows: ReviewCardRow[]): Promise<void>;
  dailyActivity(userId: string, dates: string[]): Promise<DailyActivityRow[]>;
  dailyActivitySince(userId: string, fromDate: string): Promise<DailyActivityRow[]>;
  upsertDailyActivity(userId: string, rows: DailyActivityRow[]): Promise<void>;
  streakDays(userId: string): Promise<string[]>;
  upsertLessonProgress(userId: string, rows: LessonProgressRow[]): Promise<void>;
  upsertDevice(
    userId: string,
    deviceId: string,
    lastEffectiveTs: Date,
    lastClientSeq: number,
    now: Date,
  ): Promise<void>;
  saveState(userId: string, state: ProgressStateRow, now: Date): Promise<void>;
  reviewDueCount(userId: string, now: Date): Promise<number>;
}

export interface ProgressSnapshot {
  state: ProgressStateRow | null;
  lessons: LessonProgressRow[];
  history: DailyActivityRow[];
  reviewCards: ReviewCardRow[];
  reviewDueCount: number;
}

export interface ProgressStore {
  transaction<T>(fn: (tx: ProgressTx) => Promise<T>): Promise<T>;
  /** Leitura consistente para `GET /v1/progress`. */
  snapshot(userId: string, historyFrom: string, now: Date): Promise<ProgressSnapshot>;
  /** Cartoes vencidos (`DUE_AT <= now`) por vencimento, e o total de vencidos. */
  dueCards(
    userId: string,
    now: Date,
    limit: number,
  ): Promise<{ cards: ReviewCardRow[]; dueCount: number }>;
}
