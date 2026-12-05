import { z } from 'zod';

/** ADR-0002 seção 1: envelope imutável do log de eventos de progresso. */
export const EVENT_TYPES = [
  'lesson.completed',
  'exercise.answered',
  'review.graded',
  'daily_goal.set',
  'practice.self_reported',
] as const;
export const EventTypeSchema = z.enum(EVENT_TYPES);
export type EventType = z.infer<typeof EventTypeSchema>;

/** Versões de payload aceitas por tipo. Tipos novos entram só por adição. */
export const SUPPORTED_EVENT_VERSIONS = {
  'lesson.completed': [1],
  'exercise.answered': [1],
  'review.graded': [1],
  'daily_goal.set': [1],
  'practice.self_reported': [1],
} as const;

/** Limite do payload serializado em UTF-8 (ADR-0002). */
export const MAX_EVENT_PAYLOAD_BYTES = 2048;

const UUID_V4_OR_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** UUID v4 ou v7. O servidor nunca deduz tempo do UUID. */
export const EventUuidSchema = z.string().regex(UUID_V4_OR_V7, {
  message: 'UUID inválido; use a versão 4 ou 7.',
});

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone.includes('/') || zone === 'UTC';
  } catch {
    return false;
  }
}

export const TimeZoneSchema = z
  .string()
  .max(64)
  .refine(isValidTimeZone, { message: 'Fuso IANA inválido (ex.: America/Rio_Branco).' });

const payloadSize = (payload: unknown) => new TextEncoder().encode(JSON.stringify(payload)).length;

/** Apenas FATOS: nunca XP, streak nem datas de revisão. `strictObject` rejeita campos extras. */
export const LessonCompletedPayloadSchema = z
  .strictObject({
    lessonId: z.string().regex(/^u\d{2}\.l\d{2}$/),
    exercisesTotal: z.number().int().min(0).max(100),
    exercisesCorrect: z.number().int().min(0).max(100),
    /** Duração da lição em segundos, do "Começar" ao resultado. */
    durationSeconds: z.number().int().min(0).max(86_400),
  })
  .refine((p) => p.exercisesCorrect <= p.exercisesTotal, {
    message: 'exercisesCorrect não pode passar de exercisesTotal.',
    path: ['exercisesCorrect'],
  });
export type LessonCompletedPayload = z.infer<typeof LessonCompletedPayloadSchema>;

/** Metas diárias oferecidas ao aluno (XP por dia). A primeira é a mais leve; o padrão fica em daily-goal.ts. */
export const DAILY_GOAL_OPTIONS = [10, 20, 30, 50] as const;
export type DailyGoalXp = (typeof DAILY_GOAL_OPTIONS)[number];

/** Fato: o aluno escolheu esta meta. Vale a partir do `localDate` do evento (ADR-0002 seção 4). */
export const DailyGoalSetPayloadSchema = z.strictObject({
  goalXp: z.union([z.literal(10), z.literal(20), z.literal(30), z.literal(50)]),
});
export type DailyGoalSetPayload = z.infer<typeof DailyGoalSetPayloadSchema>;

/**
 * Fato: o aluno respondeu um exercício. Só registro: o servidor não confere a resposta e NUNCA concede
 * XP, streak ou meta por este evento (quem dá XP é `lesson.completed`). A resposta bruta não trafega.
 */
export const ExerciseAnsweredPayloadSchema = z.strictObject({
  exerciseId: z.string().regex(/^u\d{2}\.l\d{2}\.e\d{2}$/),
  correct: z.boolean(),
  /** Tempo até responder, em milissegundos (até 10 min). */
  responseMs: z.number().int().min(0).max(600_000),
});
export type ExerciseAnsweredPayload = z.infer<typeof ExerciseAnsweredPayloadSchema>;

/** Lição a que o exercício pertence (`u02.l03.e01` -> `u02.l03`). */
export const lessonIdOfExercise = (exerciseId: string): string =>
  exerciseId.split('.').slice(0, 2).join('.');

/** Fato: nota 0 a 5 dada a um cartão de revisão (cifra/acorde). O SM-2 deriva do log (F1-10), não daqui. */
export const REVIEW_GRADE_MAX = 5;
export const ReviewGradedPayloadSchema = z.strictObject({
  cardId: z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/),
  grade: z.number().int().min(0).max(REVIEW_GRADE_MAX),
});
export type ReviewGradedPayload = z.infer<typeof ReviewGradedPayloadSchema>;

/** Prática declarada pelo aluno (sem verificação possível): não rende XP, streak nem meta. */
export const PRACTICE_SELF_REPORTED_MAX_SECONDS = 14_400;
export const PracticeSelfReportedPayloadSchema = z.strictObject({
  durationSeconds: z.number().int().min(1).max(PRACTICE_SELF_REPORTED_MAX_SECONDS),
});
export type PracticeSelfReportedPayload = z.infer<typeof PracticeSelfReportedPayloadSchema>;

const envelopeShape = {
  eventId: EventUuidSchema,
  schemaVersion: z.number().int().min(1),
  /** A coluna do banco tem 32 caracteres (PROGRESS_EVENTS.CONTENT_VERSION). */
  contentVersion: z.string().min(1).max(32),
  deviceId: EventUuidSchema,
  clientSeq: z.number().int().min(1),
  clientTs: z.iso.datetime({ message: 'clientTs deve ser ISO-8601 em UTC (sufixo Z).' }),
  clientTz: TimeZoneSchema,
};

export const LessonCompletedEventSchema = z
  .strictObject({
    ...envelopeShape,
    type: z.literal('lesson.completed'),
    schemaVersion: z.literal(1),
    payload: LessonCompletedPayloadSchema,
  })
  .refine((event) => payloadSize(event.payload) <= MAX_EVENT_PAYLOAD_BYTES, {
    message: `Payload acima de ${MAX_EVENT_PAYLOAD_BYTES} bytes.`,
    path: ['payload'],
  });
export type LessonCompletedEvent = z.infer<typeof LessonCompletedEventSchema>;

export const DailyGoalSetEventSchema = z
  .strictObject({
    ...envelopeShape,
    type: z.literal('daily_goal.set'),
    schemaVersion: z.literal(1),
    payload: DailyGoalSetPayloadSchema,
  })
  .refine((event) => payloadSize(event.payload) <= MAX_EVENT_PAYLOAD_BYTES, {
    message: `Payload acima de ${MAX_EVENT_PAYLOAD_BYTES} bytes.`,
    path: ['payload'],
  });
export type DailyGoalSetEvent = z.infer<typeof DailyGoalSetEventSchema>;

const eventSchema = <T extends EventType, P extends z.ZodType>(type: T, payload: P) =>
  z
    .strictObject({
      ...envelopeShape,
      type: z.literal(type),
      schemaVersion: z.literal(1),
      payload,
    })
    .refine(
      (event) => payloadSize((event as { payload: unknown }).payload) <= MAX_EVENT_PAYLOAD_BYTES,
      {
        message: `Payload acima de ${MAX_EVENT_PAYLOAD_BYTES} bytes.`,
        path: ['payload'],
      },
    );

export const ExerciseAnsweredEventSchema = eventSchema(
  'exercise.answered',
  ExerciseAnsweredPayloadSchema,
);
export type ExerciseAnsweredEvent = z.infer<typeof ExerciseAnsweredEventSchema>;

export const ReviewGradedEventSchema = eventSchema('review.graded', ReviewGradedPayloadSchema);
export type ReviewGradedEvent = z.infer<typeof ReviewGradedEventSchema>;

export const PracticeSelfReportedEventSchema = eventSchema(
  'practice.self_reported',
  PracticeSelfReportedPayloadSchema,
);
export type PracticeSelfReportedEvent = z.infer<typeof PracticeSelfReportedEventSchema>;

/**
 * Os dois tipos que o cliente já produz hoje (F1-11). Mantido estreito de propósito para não quebrar o
 * outbox do web; o servidor valida TODOS os tipos por `AnyProgressEventSchema`. Quando o cliente passar
 * a emitir os demais, ele migra para o schema completo.
 */
export const ProgressEventSchema = z.union([LessonCompletedEventSchema, DailyGoalSetEventSchema]);
export type ProgressEvent = z.infer<typeof ProgressEventSchema>;

export const AnyProgressEventSchema = z.union([
  LessonCompletedEventSchema,
  ExerciseAnsweredEventSchema,
  ReviewGradedEventSchema,
  DailyGoalSetEventSchema,
  PracticeSelfReportedEventSchema,
]);
export type AnyProgressEvent = z.infer<typeof AnyProgressEventSchema>;

/** Schema do evento completo por tipo (o servidor valida evento a evento para aceitar o lote parcialmente). */
export const EVENT_SCHEMA_BY_TYPE = {
  'lesson.completed': LessonCompletedEventSchema,
  'exercise.answered': ExerciseAnsweredEventSchema,
  'review.graded': ReviewGradedEventSchema,
  'daily_goal.set': DailyGoalSetEventSchema,
  'practice.self_reported': PracticeSelfReportedEventSchema,
} as const satisfies Record<EventType, z.ZodType>;

/** Chave de assunto gravada em `PROGRESS_EVENTS.SUBJECT_KEY` (índice de replay por lição/cartão). */
export function eventSubjectKey(event: AnyProgressEvent): string {
  switch (event.type) {
    case 'lesson.completed':
      return event.payload.lessonId;
    case 'exercise.answered':
      return lessonIdOfExercise(event.payload.exerciseId);
    case 'review.graded':
      return event.payload.cardId;
    case 'daily_goal.set':
      return 'daily_goal';
    case 'practice.self_reported':
      return 'practice';
  }
}

/** Data local (YYYY-MM-DD) de um instante UTC num fuso IANA. ADR-0002 item 3: usa o `clientTz` do evento. */
export function localDateOf(isoUtc: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(isoUtc));
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}
