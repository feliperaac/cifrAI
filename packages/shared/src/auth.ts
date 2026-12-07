import { z } from 'zod';
import { TimeZoneSchema } from './events.js';

/** Fuso padrão do produto (memória do projeto): exibição em Rio Branco, armazenamento em UTC. */
export const DEFAULT_USER_TIMEZONE = 'America/Rio_Branco';
export const DEFAULT_USER_LOCALE = 'pt-BR';

export const PASSWORD_MIN_LENGTH = 10;
/** Teto contra DoS no argon2 (memória/CPU por tentativa); bem acima de qualquer senha humana. */
export const PASSWORD_MAX_LENGTH = 128;
export const EMAIL_MAX_LENGTH = 254;
export const DISPLAY_NAME_MAX_LENGTH = 80;

/** E-mail normalizado: sem espaços nas pontas e em minúsculas (USERS tem CHECK EMAIL = LOWER(EMAIL)). */
export const EmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(EMAIL_MAX_LENGTH, 'E-mail longo demais.')
  .pipe(z.email('E-mail inválido.'));

/**
 * Só tamanho aqui (o cliente pode reutilizar para feedback imediato). A lista de senhas comuns fica na
 * API: não vale o peso no bundle do cliente. Sem regras de composição (NIST SP 800-63B). A senha é
 * normalizada em NFC antes de medir o tamanho (o mesmo texto digitado em teclados/SO diferentes dá o mesmo hash).
 */
export const NewPasswordSchema = z
  .string()
  .transform((v) => v.normalize('NFC'))
  .pipe(
    z
      .string()
      .min(PASSWORD_MIN_LENGTH, `A senha precisa de ao menos ${PASSWORD_MIN_LENGTH} caracteres.`)
      .max(PASSWORD_MAX_LENGTH, `A senha pode ter no máximo ${PASSWORD_MAX_LENGTH} caracteres.`),
  );

/** No login não se revalida a política (senhas antigas continuam entrando); só limita o tamanho. */
export const LoginPasswordSchema = z
  .string()
  .transform((v) => v.normalize('NFC'))
  .pipe(z.string().min(1).max(PASSWORD_MAX_LENGTH));

/**
 * `cookie`: navegador/PWA (cookie httpOnly). `token`: APK Capacitor, que recebe o token opaco no corpo
 * e o envia em `Authorization: Bearer` (ver ADR-0004).
 */
export const SessionDeliverySchema = z.enum(['cookie', 'token']);
export type SessionDelivery = z.infer<typeof SessionDeliverySchema>;

/** String vazia vira ausente: `''` viola os CHECKs `<> ''` do banco, então normalizamos já na borda. */
const optionalDisplayName = z
  .string()
  .trim()
  .max(DISPLAY_NAME_MAX_LENGTH)
  .optional()
  .transform((v) => (v === undefined || v === '' ? undefined : v));

/** Idade mínima para ter conta (decisão do ADR-0006) e maioridade (abaixo dela exige autorização do responsável). */
export const MIN_AGE = 13;
export const ADULT_AGE = 18;
export const MIN_BIRTH_DATE = '1900-01-01';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Data de calendário real `YYYY-MM-DD` (rejeita 2023-02-29, mês 13...). */
function parseCalendarDate(value: string): { y: number; m: number; d: number } | null {
  const match = DATE_RE.exec(value);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const t = new Date(Date.UTC(y, m - 1, d));
  const real = t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
  return real ? { y, m, d } : null;
}

const utcToday = (): string => new Date().toISOString().slice(0, 10);

/**
 * Idade completa em anos em `today` (ambas `YYYY-MM-DD`). Quem nasceu em 29/02 completa anos em 01/03
 * nos anos não bissextos (lado conservador: nunca adianta a maioridade). Lança em data inválida.
 */
export function ageOn(birthDate: string, today: string): number {
  const b = parseCalendarDate(birthDate);
  const t = parseCalendarDate(today);
  if (!b || !t) throw new RangeError('data inválida (esperado YYYY-MM-DD)');
  const beforeBirthday = t.m < b.m || (t.m === b.m && t.d < b.d);
  return t.y - b.y - (beforeBirthday ? 1 : 0);
}

/**
 * `YYYY-MM-DD`, data real, de 1900-01-01 até hoje (UTC). Não decide a idade mínima: isso é regra do
 * servidor (`ageOn`) para responder 403 AGE_NOT_ALLOWED em vez de 400.
 */
export const BirthDateSchema = z
  .string()
  .refine((v) => parseCalendarDate(v) !== null, 'Data de nascimento inválida.')
  .refine((v) => v >= MIN_BIRTH_DATE, 'Data de nascimento inválida.')
  .refine((v) => v <= utcToday(), 'A data de nascimento não pode ser futura.');

/** Declaração de que o responsável legal autorizou (13 a 17 anos); autodeclarada, sem verificação no MVP. */
const guardianConsentField = z.boolean().default(false);

export const RegisterRequestSchema = z.object({
  email: EmailSchema,
  password: NewPasswordSchema,
  displayName: optionalDisplayName,
  birthDate: BirthDateSchema,
  guardianConsent: guardianConsentField,
  timezone: TimeZoneSchema.default(DEFAULT_USER_TIMEZONE),
  delivery: SessionDeliverySchema.default('cookie'),
});
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z.object({
  email: EmailSchema,
  password: LoginPasswordSchema,
  delivery: SessionDeliverySchema.default('cookie'),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

/** UUID em formato canônico, sem exigir versão (o RAW(16) pode vir de SYS_GUID). */
const IdSchema = z.guid();

export const AuthUserSchema = z.object({
  id: IdSchema,
  email: z.string(),
  displayName: z.string().nullable(),
  timezone: z.string(),
  locale: z.string(),
  leftHanded: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type AuthUser = z.infer<typeof AuthUserSchema>;

export const AuthSessionResponseSchema = z.object({
  user: AuthUserSchema,
  /** Fim da validade ociosa da sessão (UTC). */
  expiresAt: z.iso.datetime(),
  /** Só presente quando `delivery: 'token'`. Nunca é gravado em claro no servidor. */
  sessionToken: z.string().optional(),
});
export type AuthSessionResponse = z.infer<typeof AuthSessionResponseSchema>;

export const MeResponseSchema = z.object({
  user: AuthUserSchema,
  /** Época do progresso (ADR-0007): o app compara com a do cache para detectar reset sem sync. */
  progressEpoch: z.number().int().min(0).default(0),
});
export type MeResponse = z.infer<typeof MeResponseSchema>;

/** ID token do Google (JWT): ~1 a 2 KB; teto folgado contra abuso. */
export const GOOGLE_CREDENTIAL_MAX_LENGTH = 4096;
export const SIGNUP_TOKEN_MAX_LENGTH = 2048;

export const GoogleLoginRequestSchema = z.object({
  credential: z.string().min(1).max(GOOGLE_CREDENTIAL_MAX_LENGTH),
  timezone: TimeZoneSchema.default(DEFAULT_USER_TIMEZONE),
  delivery: SessionDeliverySchema.default('cookie'),
});
export type GoogleLoginRequest = z.infer<typeof GoogleLoginRequestSchema>;

export const GoogleCompleteRequestSchema = z.object({
  signupToken: z.string().min(1).max(SIGNUP_TOKEN_MAX_LENGTH),
  birthDate: BirthDateSchema,
  displayName: optionalDisplayName,
  guardianConsent: guardianConsentField,
  timezone: TimeZoneSchema.default(DEFAULT_USER_TIMEZONE),
  delivery: SessionDeliverySchema.default('cookie'),
});
export type GoogleCompleteRequest = z.infer<typeof GoogleCompleteRequestSchema>;

/**
 * `authenticated` (200 no login; 201 no complete): mesmos campos de AuthSessionResponse.
 * `signup_required` (200): conta ainda não existe; nada foi gravado.
 */
export const GoogleAuthResponseSchema = z.discriminatedUnion('status', [
  AuthSessionResponseSchema.extend({ status: z.literal('authenticated') }),
  z.object({
    status: z.literal('signup_required'),
    signupToken: z.string(),
    profile: z.object({ email: z.string(), displayName: z.string().nullable() }),
  }),
]);
export type GoogleAuthResponse = z.infer<typeof GoogleAuthResponseSchema>;

export const ProvidersResponseSchema = z.object({
  google: z.object({ clientId: z.string() }).nullable(),
});
export type ProvidersResponse = z.infer<typeof ProvidersResponseSchema>;

export const AUTH_ERROR_CODES = [
  'VALIDATION_ERROR',
  'WEAK_PASSWORD',
  'EMAIL_TAKEN',
  'INVALID_CREDENTIALS',
  'UNAUTHORIZED',
  /** Conta desativada (admin ou exclusao em andamento sem janela): 403; so quem provou a credencial ve este codigo. */
  'ACCOUNT_DISABLED',
  /** Conta com exclusao agendada (janela de arrependimento, ADR-0007): 403. */
  'ACCOUNT_PENDING_DELETION',
  'CSRF_REJECTED',
  'RATE_LIMITED',
  'AGE_NOT_ALLOWED',
  'GUARDIAN_CONSENT_REQUIRED',
  'GOOGLE_TOKEN_INVALID',
  'SIGNUP_TOKEN_INVALID',
  'GOOGLE_NOT_CONFIGURED',
  'GOOGLE_UNAVAILABLE',
] as const;
export type AuthErrorCode = (typeof AUTH_ERROR_CODES)[number];
