import { z } from 'zod';
import { EventUuidSchema, TimeZoneSchema } from './events.js';

/** Limites do lote (ADR-0002 seção 5). O limite de bytes é aplicado pelo servidor na camada HTTP. */
export const SYNC_MAX_EVENTS = 100;
export const SYNC_MAX_BODY_BYTES = 256 * 1024;

const LocalDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Envelope do lote. Cada evento só precisa de `eventId` aqui: a validação do evento em si é feita
 * evento a evento no servidor, para um evento ruim não derrubar o lote (aceitação parcial).
 */
export const SyncRequestSchema = z.strictObject({
  deviceId: EventUuidSchema,
  /** Relógio do cliente no envio; o servidor corrige o `clientTs` pela diferença (skew). */
  sentAt: z.iso.datetime({ message: 'sentAt deve ser ISO-8601 em UTC (sufixo Z).' }),
  guestClaim: z.strictObject({ guestId: EventUuidSchema }).optional(),
  /**
   * Época do progresso que o cliente conhece (ADR-0007). Menor que a do servidor com reset ativo: os
   * eventos são recusados com `PROGRESS_RESET` e guardados como órfãos. Ausente = cliente antigo.
   */
  progressEpoch: z.number().int().min(0).optional(),
  events: z
    .array(z.looseObject({ eventId: EventUuidSchema }))
    .min(1)
    .max(SYNC_MAX_EVENTS),
});
export type SyncRequest = z.infer<typeof SyncRequestSchema>;

export const SYNC_RESULT_STATUSES = ['accepted', 'duplicate', 'rejected'] as const;

/**
 * Motivos de rejeição definitivos: o cliente remove o evento do outbox e guarda para diagnóstico.
 * `EVENT_ID_CONFLICT` cobre também "id pertence a outro usuário": o cliente não distingue os dois casos
 * (F1-22); a diferença fica só no log do servidor. `DAILY_QUOTA_EXCEEDED` e `GUEST_CLAIM_LIMIT` travam
 * abuso e não aparecem no uso normal.
 */
export const SYNC_REJECT_CODES = [
  'INVALID_PAYLOAD',
  'UNSUPPORTED_SCHEMA_VERSION',
  'UNSUPPORTED_EVENT_TYPE',
  'UNKNOWN_CONTENT_REF',
  'EVENT_ID_CONFLICT',
  'GUEST_ALREADY_CLAIMED',
  'GUEST_CLAIM_LIMIT',
  'DAILY_QUOTA_EXCEEDED',
  'DEVICE_MISMATCH',
  /** Reset de progresso (ADR-0007): o evento fica arquivado como órfão no servidor; o cliente limpa cache e fila. */
  'PROGRESS_RESET',
] as const;
/** Avisos em eventos aceitos. */
export const SYNC_WARNING_CODES = ['IMPLAUSIBLE_DURATION'] as const;

export const SyncResultSchema = z.object({
  eventId: z.string(),
  status: z.enum(SYNC_RESULT_STATUSES),
  code: z.enum([...SYNC_REJECT_CODES, ...SYNC_WARNING_CODES]).optional(),
});
export type SyncResult = z.infer<typeof SyncResultSchema>;

export const StreakStateSchema = z.object({
  current: z.number().int().min(0),
  best: z.number().int().min(0),
  lastDate: LocalDateSchema.nullable(),
});

/** Resumo devolvido a cada sync (e dentro de `GET /v1/progress`). */
export const SyncStateSchema = z.object({
  xpTotal: z.number().int().min(0),
  todayXp: z.number().int().min(0),
  dailyGoalXp: z.number().int().min(0),
  streak: StreakStateSchema,
  reviewDueCount: z.number().int().min(0),
  rulesVersion: z.number().int().min(1),
  stateVersion: z.number().int().min(0),
  /** Sobe a cada reset ou desfazer de progresso (ADR-0007). Cache antigo sem o campo vale 0. */
  progressEpoch: z.number().int().min(0).default(0),
});
export type SyncState = z.infer<typeof SyncStateSchema>;

export const SyncResponseSchema = z.object({
  results: z.array(SyncResultSchema),
  state: SyncStateSchema,
  serverTime: z.iso.datetime(),
});
export type SyncResponse = z.infer<typeof SyncResponseSchema>;

export const PROGRESS_HISTORY_MAX_DAYS = 90;
export const PROGRESS_HISTORY_DEFAULT_DAYS = 30;

/** Query de `GET /v1/progress`. `tz` define o "hoje" do aluno (padrão: fuso do perfil). */
export const ProgressQuerySchema = z.object({
  tz: TimeZoneSchema.optional(),
  days: z.coerce
    .number()
    .int()
    .min(1)
    .max(PROGRESS_HISTORY_MAX_DAYS)
    .default(PROGRESS_HISTORY_DEFAULT_DAYS),
});
export type ProgressQuery = z.infer<typeof ProgressQuerySchema>;

export const LessonProgressEntrySchema = z.object({
  lessonId: z.string(),
  completions: z.number().int().min(0),
  bestScore: z.number().int().min(0).max(100).nullable(),
  firstCompletedAt: z.iso.datetime().nullable(),
  lastCompletedAt: z.iso.datetime().nullable(),
});

export const DailyActivityEntrySchema = z.object({
  date: LocalDateSchema,
  xp: z.number().int().min(0),
  lessonsCompleted: z.number().int().min(0),
  goalXp: z.number().int().min(0),
  goalMet: z.boolean(),
  countsForStreak: z.boolean(),
});

export const ReviewCardEntrySchema = z.object({
  cardId: z.string(),
  easiness: z.number(),
  intervalDays: z.number().int().min(0),
  repetitions: z.number().int().min(0),
  dueAt: z.iso.datetime(),
  lastReviewedAt: z.iso.datetime().nullable(),
});

export const ProgressResponseSchema = z.object({
  /** Dia local ("hoje") usado nos cálculos, no fuso de `tz`. */
  today: LocalDateSchema,
  state: SyncStateSchema,
  lessons: z.array(LessonProgressEntrySchema),
  history: z.array(DailyActivityEntrySchema),
  reviewCards: z.array(ReviewCardEntrySchema),
  serverTime: z.iso.datetime(),
});
export type ProgressResponse = z.infer<typeof ProgressResponseSchema>;

// --- Currículo (catálogo servido a partir de packages/content) -----------------------------------

export const CatalogLessonSchema = z.object({
  id: z.string(),
  title: z.string(),
  objective: z.string(),
  category: z.string(),
  xp: z.number().int().min(1),
  exerciseCount: z.number().int().min(1),
  prerequisites: z.array(z.string()),
});

export const CatalogUnitSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  lessons: z.array(CatalogLessonSchema),
});

/** Lição aposentada: some da trilha, mas segue válida em eventos antigos (ADR-0002 seção 4). */
export const RetiredLessonSchema = z.object({
  id: z.string(),
  xp: z.number().int().min(1),
  exerciseCount: z.number().int().min(1),
});

export const CurriculumResponseSchema = z.object({
  contentVersion: z.string(),
  courseId: z.string().nullable(),
  units: z.array(CatalogUnitSchema),
  retiredLessons: z.array(RetiredLessonSchema),
});
export type CurriculumResponse = z.infer<typeof CurriculumResponseSchema>;

// --- Revisao espacada (F1-10) --------------------------------------------------------------------

export const REVIEW_DUE_DEFAULT_LIMIT = 20;
export const REVIEW_DUE_MAX_LIMIT = 50;

/** Query de `GET /v1/review/due`. */
export const ReviewDueQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(REVIEW_DUE_MAX_LIMIT).default(REVIEW_DUE_DEFAULT_LIMIT),
});
export type ReviewDueQuery = z.infer<typeof ReviewDueQuerySchema>;

/** Cartoes vencidos (`DUE_AT <= agora`) por vencimento mais antigo; `dueCount` e o total, nao so a pagina. */
export const ReviewDueResponseSchema = z.object({
  cards: z.array(ReviewCardEntrySchema),
  dueCount: z.number().int().min(0),
  serverTime: z.iso.datetime(),
});
export type ReviewDueResponse = z.infer<typeof ReviewDueResponseSchema>;
