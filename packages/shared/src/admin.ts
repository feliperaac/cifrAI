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
