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

// ---------------------------------------------------------------------------------------------------------------------
// F1-26.6d: leitura da trilha de auditoria e ações administrativas destrutivas (step-up + motivo + Idempotency-Key).
// ---------------------------------------------------------------------------------------------------------------------

export const ADMIN_AUDIT_PAGE_DEFAULT = 50;
export const ADMIN_REASON_MIN = 10;
export const ADMIN_REASON_MAX = 500;
/** Janela de `Idempotency-Key`: o servidor guarda a resposta de sucesso por este tempo. */
export const ADMIN_IDEMPOTENCY_TTL_SECONDS = 24 * 3600;
/** Cabeçalho obrigatório das ações destrutivas: 8 a 64 caracteres seguros (ex.: UUID). */
export const AdminIdempotencyKeySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{8,64}$/,
    'Idempotency-Key inválida (8 a 64 caracteres: letras, dígitos, _ e -).',
  );

/** `GET /admin-api/audit`: filtros pelo que o banco indexa de forma útil; o cursor é opaco. */
export const AdminAuditQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(ADMIN_PAGE_MAX).default(ADMIN_AUDIT_PAGE_DEFAULT),
    cursor: cursor.optional(),
    action: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9_.]*$/, 'Ação inválida.')
      .optional(),
    result: z.enum(['ok', 'denied', 'error']).optional(),
    target: z.uuid().optional(),
  })
  .strict();
export type AdminAuditQuery = z.infer<typeof AdminAuditQuerySchema>;

/** Sem `prev_hash`/`row_hash`/sal/digest/IP/user-agent: o banco nem devolve esses campos. */
export const AdminAuditItemSchema = z.object({
  chainSeq: z.number().int(),
  occurredAt: z.string(),
  adminId: z.uuid().nullable(),
  adminEmail: z.string().nullable(),
  action: z.string(),
  targetUserId: z.uuid().nullable(),
  result: z.enum(['ok', 'denied', 'error']),
  reason: z.string().nullable(),
  requestId: z.string().nullable(),
  code: z.string().nullable(),
  scope: z.string().nullable(),
});
export type AdminAuditItem = z.infer<typeof AdminAuditItemSchema>;
export const AdminAuditResponseSchema = z.object({
  items: z.array(AdminAuditItemSchema),
  nextCursor: z.string().nullable(),
});
export type AdminAuditResponse = z.infer<typeof AdminAuditResponseSchema>;

/** Motivo (texto livre auditado): 10 a 500 caracteres após `trim`; o banco reconfere. */
const reason = z
  .string()
  .trim()
  .min(ADMIN_REASON_MIN, 'Informe o motivo (mínimo de 10 caracteres).')
  .max(ADMIN_REASON_MAX)
  .refine(noNul, 'Texto inválido.');

export const AdminActionBodySchema = z.object({ reason }).strict();
export type AdminActionBody = z.infer<typeof AdminActionBodySchema>;

/** `immediate`: exclusão sem a janela de 7 dias (executada pelo agendador da F1-26.6f). */
export const AdminScheduleDeletionBodySchema = z
  .object({ reason, immediate: z.boolean().default(false) })
  .strict();
export type AdminScheduleDeletionBody = z.infer<typeof AdminScheduleDeletionBodySchema>;

export const AdminResetIdParamsSchema = z.object({
  resetId: z.string().regex(/^[1-9]\d{0,14}$/, 'Identificador inválido.'),
});

export const AdminActionOkSchema = z.object({ ok: z.literal(true) });
export const AdminRevokeResponseSchema = AdminActionOkSchema.extend({
  revoked: z.number().int().min(0),
});
export const AdminResetProgressResponseSchema = AdminActionOkSchema.extend({
  resetId: z.number().int(),
  eventCount: z.number().int(),
  xpBefore: z.number().int(),
  progressEpoch: z.number().int(),
});
export const AdminUndoResetResponseSchema = AdminActionOkSchema.extend({
  resetId: z.number().int(),
  restoredEvents: z.number().int(),
  orphanEvents: z.number().int(),
  progressEpoch: z.number().int(),
  /** O replay das projeções é da F1-26.3; até lá o estado fica marcado como pendente. */
  rebuildPending: z.boolean(),
});
export const AdminScheduleDeletionResponseSchema = AdminActionOkSchema.extend({
  scheduledFor: z.iso.datetime(),
  revoked: z.number().int().min(0),
});
