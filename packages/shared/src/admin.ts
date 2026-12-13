import { z } from 'zod';

/** Passo de 30 s, 6 dígitos (RFC 6238); o recovery code tem 12 caracteres em 3 grupos (`XXXX-XXXX-XXXX`). */
export const ADMIN_TOTP_DIGITS = 6;
/** Step-up TOTP vale por 5 minutos (ADR-0007; o banco confere em `int_actor_error`). */
export const ADMIN_STEPUP_WINDOW_SECONDS = 300;

const adminEmail = z.string().trim().toLowerCase().min(3).max(254).pipe(z.email());
/** Código de 6 dígitos (TOTP) ou código de recuperação; a rota decide pelo formato. */
const adminCode = z.string().trim().min(6).max(32);

/** `POST /admin-api/auth/login`: senha + (TOTP ou recovery code) num só passo. */
export const AdminLoginRequestSchema = z.object({
  email: adminEmail,
  password: z.string().min(1).max(256),
  code: adminCode,
});
export type AdminLoginRequest = z.infer<typeof AdminLoginRequestSchema>;

export const AdminRoleSchema = z.enum(['owner', 'viewer']);

/** O token de sessão só viaja no cookie; o `csrfToken` vai no cabeçalho `X-CSRF-Token` das requisições não seguras. */
export const AdminLoginResponseSchema = z.object({
  csrfToken: z.string().min(1),
  idleExpiresAt: z.iso.datetime(),
  absoluteExpiresAt: z.iso.datetime(),
});
export type AdminLoginResponse = z.infer<typeof AdminLoginResponseSchema>;

/** `POST /admin-api/auth/stepup`: só TOTP novo (recovery code não serve de step-up). */
export const AdminStepUpRequestSchema = z.object({
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Informe os 6 dígitos do app autenticador.'),
});
export type AdminStepUpRequest = z.infer<typeof AdminStepUpRequestSchema>;

export const AdminStepUpResponseSchema = z.object({
  stepUpUntil: z.iso.datetime(),
});

export const AdminMeResponseSchema = z.object({
  admin: z.object({ id: z.uuid(), email: z.string(), role: AdminRoleSchema }),
  csrfToken: z.string().min(1),
  session: z.object({
    idleExpiresAt: z.iso.datetime(),
    absoluteExpiresAt: z.iso.datetime(),
  }),
  stepUp: z.object({
    active: z.boolean(),
    /** Fim da janela do step-up; null se nunca houve ou já expirou. */
    until: z.iso.datetime().nullable(),
  }),
});
export type AdminMeResponse = z.infer<typeof AdminMeResponseSchema>;

export const AdminHealthResponseSchema = z.object({ status: z.literal('ok') });

// ---------------------------------------------------------------------------------------------------------------------
// F1-26.6b: leituras do back-office (só pelas views `admin_v_*`; nada de hash de senha, segredo TOTP ou token).
// ---------------------------------------------------------------------------------------------------------------------

export const ADMIN_PAGE_DEFAULT = 25;
export const ADMIN_PAGE_MAX = 100;
/** Janela máxima de `GET /metrics/daily`, em dias (evita varredura ampla das agregações). */
export const ADMIN_METRICS_MAX_DAYS = 366;

const noNul = (s: string) => !s.includes('\u0000');
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use AAAA-MM-DD.')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'Data inexistente.');
const cursor = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/, 'Cursor inválido.');
const pageLimit = z.coerce.number().int().min(1).max(ADMIN_PAGE_MAX).default(ADMIN_PAGE_DEFAULT);

export const AdminUserStatusSchema = z.enum(['active', 'disabled', 'pending_deletion']);
export type AdminUserStatus = z.infer<typeof AdminUserStatusSchema>;

/** `GET /admin-api/users`: busca por e-mail/nome (contém, sem curingas) ou UUID exato; paginação por cursor opaco. */
export const AdminUserListQuerySchema = z
  .object({
    q: z.string().trim().max(100).refine(noNul, 'Texto inválido.').optional(),
    status: AdminUserStatusSchema.optional(),
    provider: z.enum(['password', 'google']).optional(),
    createdFrom: isoDate.optional(),
    createdTo: isoDate.optional(),
    limit: pageLimit,
    cursor: cursor.optional(),
  })
  .strict();
export type AdminUserListQuery = z.infer<typeof AdminUserListQuerySchema>;

/** Paginação dos logs de um usuário (`auth-events`, `sync-batches`, `sessions`, `progress-resets`). */
export const AdminPageQuerySchema = z
  .object({ limit: pageLimit, cursor: cursor.optional() })
  .strict();
export type AdminPageQuery = z.infer<typeof AdminPageQuerySchema>;

export const AdminUserIdParamsSchema = z.object({ id: z.uuid() });

export const AdminUserListItemSchema = z.object({
  id: z.uuid(),
  /** Mascarado (`a***@dominio`); o e-mail completo só vem no detalhe, que é auditado. */
  emailMasked: z.string(),
  status: AdminUserStatusSchema,
  hasPassword: z.boolean(),
  hasGoogle: z.boolean(),
  createdAt: z.iso.datetime(),
  xpTotal: z.number().int(),
  streakCurrent: z.number().int(),
});
export type AdminUserListItem = z.infer<typeof AdminUserListItemSchema>;

export const AdminUserListResponseSchema = z.object({
  items: z.array(AdminUserListItemSchema),
  nextCursor: z.string().nullable(),
});
export type AdminUserListResponse = z.infer<typeof AdminUserListResponseSchema>;

export const AdminUserDetailSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  displayName: z.string().nullable(),
  status: AdminUserStatusSchema,
  hasPassword: z.boolean(),
  hasGoogle: z.boolean(),
  ageBand: z.enum(['<18', '18+']).nullable(),
  guardianConsentAt: z.iso.datetime().nullable(),
  timezone: z.string(),
  createdAt: z.iso.datetime(),
  disabledAt: z.iso.datetime().nullable(),
  deletionScheduledFor: z.iso.datetime().nullable(),
  xpTotal: z.number().int(),
  streakCurrent: z.number().int(),
  streakBest: z.number().int(),
  progressEpoch: z.number().int(),
  lastActivityDate: z.string().nullable(),
});
export type AdminUserDetail = z.infer<typeof AdminUserDetailSchema>;

const logPage = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

export const AdminAuthEventSchema = z.object({
  id: z.number().int(),
  eventType: z.string(),
  reason: z.string().nullable(),
  occurredAt: z.iso.datetime(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  clientKind: z.string().nullable(),
});
export const AdminAuthEventsResponseSchema = logPage(AdminAuthEventSchema);

export const AdminSyncBatchSchema = z.object({
  id: z.number().int(),
  deviceId: z.uuid(),
  accepted: z.number().int(),
  duplicate: z.number().int(),
  rejected: z.number().int(),
  rejectCodes: z.record(z.string(), z.unknown()),
  receivedAt: z.iso.datetime(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  progressEpoch: z.number().int().nullable(),
});
export const AdminSyncBatchesResponseSchema = logPage(AdminSyncBatchSchema);

/** Sessões do app do usuário: nunca `token_hash` (a view nem tem a coluna). */
export const AdminUserSessionSchema = z.object({
  id: z.uuid(),
  clientKind: z.string().nullable(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  absoluteExpiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
});
export const AdminUserSessionsResponseSchema = logPage(AdminUserSessionSchema);

export const AdminProgressResetSchema = z.object({
  id: z.number().int(),
  source: z.string(),
  resetAt: z.iso.datetime(),
  eventCount: z.number().int(),
  xpBefore: z.number().int(),
  undoneAt: z.iso.datetime().nullable(),
  purgedAt: z.iso.datetime().nullable(),
});
export const AdminProgressResetsResponseSchema = logPage(AdminProgressResetSchema);

/** `GET /admin-api/metrics/daily`: dias UTC; dias sem atividade nem cadastro não aparecem (o cliente completa com zero). */
export const AdminMetricsQuerySchema = z
  .object({ from: isoDate.optional(), to: isoDate.optional() })
  .strict();
export type AdminMetricsQuery = z.infer<typeof AdminMetricsQuerySchema>;

export const AdminMetricsDaySchema = z.object({
  day: isoDate,
  signups: z.number().int(),
  activeUsers: z.number().int(),
  xp: z.number().int(),
  lessonsCompleted: z.number().int(),
});
export const AdminMetricsResponseSchema = z.object({
  from: isoDate,
  to: isoDate,
  days: z.array(AdminMetricsDaySchema),
});
export type AdminMetricsResponse = z.infer<typeof AdminMetricsResponseSchema>;
