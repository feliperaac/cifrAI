import { z } from 'zod';
import {
  AuthUserSchema,
  DISPLAY_NAME_MAX_LENGTH,
  EmailSchema,
  GOOGLE_CREDENTIAL_MAX_LENGTH,
  LoginPasswordSchema,
} from './auth.js';
import { TimeZoneSchema } from './events.js';

/** Palavra que o titular digita para confirmar a exclusão (ADR-0007, decisão 8). Comparação exata. */
export const DELETION_CONFIRMATION_WORD = 'EXCLUIR';
/** Janela de arrependimento padrão (dias). */
export const DELETION_WINDOW_DAYS = 7;

/** Reautenticação: exatamente uma prova, a senha ou o ID token do Google (conta só-Google). */
const proofFields = {
  password: LoginPasswordSchema.optional(),
  credential: z.string().min(1).max(GOOGLE_CREDENTIAL_MAX_LENGTH).optional(),
};
const hasExactlyOneProof = (v: {
  password?: string | undefined;
  credential?: string | undefined;
}) => (v.password !== undefined) !== (v.credential !== undefined);
const PROOF_MESSAGE = 'Informe a senha ou a credencial do Google (apenas uma).';

/** `POST /v1/account/deletion` (sessão válida + reautenticação + palavra de confirmação). */
export const DeletionRequestSchema = z
  .object({
    confirmation: z.literal(DELETION_CONFIRMATION_WORD, {
      error: `Digite ${DELETION_CONFIRMATION_WORD} para confirmar.`,
    }),
    /** true = sem janela de arrependimento; a execução ocorre na próxima rodada do executor. */
    immediate: z.boolean().default(false),
    ...proofFields,
  })
  .refine(hasExactlyOneProof, { message: PROOF_MESSAGE });
export type DeletionRequest = z.infer<typeof DeletionRequestSchema>;

/**
 * `DELETE /v1/account/deletion`: sem sessão (a conta em exclusão não tem sessão). Senha exige `email`; o ID token do
 * Google identifica a conta pelo `sub`.
 */
export const DeletionCancelRequestSchema = z
  .object({ email: EmailSchema.optional(), ...proofFields })
  .refine(hasExactlyOneProof, { message: PROOF_MESSAGE })
  .refine((v) => v.password === undefined || v.email !== undefined, {
    message: 'Informe o e-mail.',
    path: ['email'],
  });
export type DeletionCancelRequest = z.infer<typeof DeletionCancelRequestSchema>;

export const DeletionScheduledResponseSchema = z.object({
  status: z.literal('scheduled'),
  /** Quando a conta será apagada (UTC); com `immediate`, o instante do pedido. */
  scheduledFor: z.iso.datetime(),
  immediate: z.boolean(),
});
export type DeletionScheduledResponse = z.infer<typeof DeletionScheduledResponseSchema>;

export const DeletionCancelledResponseSchema = z.object({ status: z.literal('cancelled') });
export type DeletionCancelledResponse = z.infer<typeof DeletionCancelledResponseSchema>;

/** Códigos novos da exclusão (além de ACCOUNT_PENDING_DELETION, INVALID_CREDENTIALS e RATE_LIMITED). */
export const ACCOUNT_DELETION_ERROR_CODES = [
  /** Cancelamento sem exclusão pendente. */
  'DELETION_NOT_PENDING',
  /** Fora da janela (já vencida/imediata) ou pedida pelo suporte: não cancelável pelo titular. */
  'DELETION_NOT_CANCELLABLE',
] as const;
export type AccountDeletionErrorCode = (typeof ACCOUNT_DELETION_ERROR_CODES)[number];

/**
 * `PATCH /v1/account/profile` (LGPD art. 18, III): só o que o titular pode corrigir sem reconfirmação. E-mail (exige
 * reconfirmação) e data de nascimento (afeta a regra de idade) ficam fora e seguem por pedido ao controlador.
 * `displayName: null` ou `''` limpa o nome; campo ausente = não altera.
 */
export const ProfileUpdateRequestSchema = z
  .strictObject({
    displayName: z
      .string()
      .trim()
      .max(DISPLAY_NAME_MAX_LENGTH)
      .nullable()
      .transform((v) => (v === '' ? null : v))
      .optional(),
    timezone: TimeZoneSchema.optional(),
    locale: z
      .string()
      .regex(/^[a-z]{2,3}(-[A-Z]{2})?$/, 'Idioma inválido.')
      .optional(),
    leftHanded: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Informe ao menos um campo para alterar.',
  });
export type ProfileUpdateRequest = z.infer<typeof ProfileUpdateRequestSchema>;

export const ProfileUpdateResponseSchema = z.object({ user: AuthUserSchema });
export type ProfileUpdateResponse = z.infer<typeof ProfileUpdateResponseSchema>;

/** Teto de eventos de progresso no export (o sinalizador `eventsTruncated` avisa se passou). */
export const EXPORT_MAX_EVENTS = 20_000;
export const ACCOUNT_EXPORT_FORMAT = 'cifrai.export.v1';

/**
 * `GET /v1/account/export` (LGPD art. 18, V): só dados do próprio titular. Sem hash de senha, `google_sub`, tokens, IDs de
 * sessão nem IPs completos. `authEvents` e `syncBatches` (até 200 linhas cada, mais recentes primeiro) vêm de funções
 * SECURITY DEFINER do banco (V025): IP só truncado (/24 IPv4, /48 IPv6) e user agent resumido (80 caracteres). Campos
 * aditivos: o formato segue `cifrai.export.v1`.
 */
export const AccountExportSchema = z.object({
  format: z.literal(ACCOUNT_EXPORT_FORMAT),
  exportedAt: z.iso.datetime(),
  profile: z.object({
    id: z.guid(),
    email: z.string(),
    displayName: z.string().nullable(),
    birthDate: z.string().nullable(),
    guardianConsentAt: z.iso.datetime().nullable(),
    timezone: z.string(),
    locale: z.string(),
    leftHanded: z.boolean(),
    createdAt: z.iso.datetime(),
    hasPassword: z.boolean(),
    hasGoogleLogin: z.boolean(),
  }),
  progress: z.object({
    state: z
      .object({
        xpTotal: z.number().int(),
        streakCurrent: z.number().int(),
        streakBest: z.number().int(),
        streakLastDate: z.string().nullable(),
        dailyGoalXp: z.number().int(),
        updatedAt: z.iso.datetime(),
      })
      .nullable(),
    lessons: z.array(
      z.object({
        lessonId: z.string(),
        completions: z.number().int(),
        bestScore: z.number().int().nullable(),
        firstCompletedAt: z.iso.datetime().nullable(),
        lastCompletedAt: z.iso.datetime().nullable(),
      }),
    ),
    reviewCards: z.array(
      z.object({
        cardId: z.string(),
        easiness: z.number(),
        intervalDays: z.number().int(),
        repetitions: z.number().int(),
        dueAt: z.iso.datetime(),
        lastReviewedAt: z.iso.datetime().nullable(),
      }),
    ),
    dailyActivity: z.array(
      z.object({
        localDate: z.string(),
        xp: z.number().int(),
        lessonsCompleted: z.number().int(),
        goalXp: z.number().int(),
        goalMet: z.boolean(),
      }),
    ),
    devices: z.array(
      z.object({
        deviceId: z.guid(),
        firstSeenAt: z.iso.datetime(),
        lastSyncAt: z.iso.datetime(),
      }),
    ),
    events: z.array(
      z.object({
        id: z.guid(),
        deviceId: z.guid(),
        type: z.string(),
        subjectKey: z.string().nullable(),
        payload: z.record(z.string(), z.unknown()),
        effectiveAt: z.iso.datetime(),
        localDate: z.string(),
        receivedAt: z.iso.datetime(),
      }),
    ),
    eventsTruncated: z.boolean(),
  }),
  sessions: z.array(
    z.object({
      clientKind: z.enum(['web', 'native']),
      createdAt: z.iso.datetime(),
      lastSeenAt: z.iso.datetime(),
      expiresAt: z.iso.datetime(),
      revokedAt: z.iso.datetime().nullable(),
    }),
  ),
  authEvents: z.array(
    z.object({
      eventType: z.string(),
      reason: z.string().nullable(),
      occurredAt: z.iso.datetime(),
      ipTruncated: z.string().nullable(),
      userAgentSummary: z.string().nullable(),
      clientKind: z.enum(['web', 'native']).nullable(),
    }),
  ),
  syncBatches: z.array(
    z.object({
      receivedAt: z.iso.datetime(),
      accepted: z.number().int(),
      duplicate: z.number().int(),
      rejected: z.number().int(),
      ipTruncated: z.string().nullable(),
      userAgentSummary: z.string().nullable(),
    }),
  ),
});
export type AccountExport = z.infer<typeof AccountExportSchema>;
