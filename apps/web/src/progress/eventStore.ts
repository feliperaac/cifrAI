import {
  AnyProgressEventSchema,
  type DailyGoalSetEvent,
  type ExerciseAnsweredEvent,
  type LessonCompletedEvent,
  type PracticeSelfReportedEvent,
  type ReviewGradedEvent,
} from '@cifrai/shared';

/**
 * Registro local de um evento. `lessonXp` é metadado LOCAL (XP do catálogo no momento da conclusão,
 * para recalcular a estimativa offline); não faz parte do envelope nem vai no payload (ADR-0002).
 */
export interface StoredLessonEvent {
  event: LessonCompletedEvent;
  lessonXp: number;
}

/** Registro de `daily_goal.set`: só fatos, sem XP. */
export interface StoredGoalEvent {
  event: DailyGoalSetEvent;
}

/** Demais fatos do log (revisão, exercício, prática): vão ao servidor, não alteram XP/streak/meta. */
export interface StoredFactEvent {
  event: ReviewGradedEvent | ExerciseAnsweredEvent | PracticeSelfReportedEvent;
}

export type StoredRecord = StoredLessonEvent | StoredGoalEvent | StoredFactEvent;

export const isLessonRecord = (record: StoredRecord): record is StoredLessonEvent =>
  record.event.type === 'lesson.completed';
export const isGoalRecord = (record: StoredRecord): record is StoredGoalEvent =>
  record.event.type === 'daily_goal.set';
export const isReviewRecord = (record: StoredRecord): record is { event: ReviewGradedEvent } =>
  record.event.type === 'review.graded';

export interface AppendMeta {
  deviceId: string;
  clientSeq: number;
}

export type AppendStatus = 'added' | 'duplicate';

/** Valida um registro lido do armazenamento; o que não passa no schema é ignorado (nunca enviado). */
export function parseRecord(value: unknown): StoredRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const { event, lessonXp } = value as { event?: unknown; lessonXp?: unknown };
  const parsed = AnyProgressEventSchema.safeParse(event);
  if (!parsed.success) return null;
  const data = parsed.data;
  if (data.type === 'lesson.completed') {
    if (typeof lessonXp !== 'number' || !Number.isFinite(lessonXp)) return null;
    return { event: data, lessonXp };
  }
  if (data.type === 'daily_goal.set') return { event: data };
  return { event: data };
}

export const bySeq = (a: StoredRecord, b: StoredRecord): number =>
  a.event.clientSeq - b.event.clientSeq;
