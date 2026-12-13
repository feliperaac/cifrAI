import { createHash } from 'node:crypto';
import {
  DeletionCancelRequestSchema,
  DeletionCancelledResponseSchema,
  DeletionRequestSchema,
  DeletionScheduledResponseSchema,
  AccountExportSchema,
  ProfileUpdateRequestSchema,
  ProfileUpdateResponseSchema,
} from '@cifrai/shared';
import type { FastifyInstance } from 'fastify';
import { originOf } from '../activity/origin.js';
import type { AccountService } from '../account/service.js';
import { AttemptLimiter } from '../auth/attempt-limiter.js';
import type { UserHook } from '../auth/guard.js';
import { clearSessionCookie } from './auth.js';
import { AppError } from '../errors.js';

export interface AccountLimits {
  /** `POST /v1/account/deletion`, por IP. O limite por usuario (5/h, ADR-0007) fica na guarda. */
  requestPerIp: { max: number; windowMs: number };
  /** `DELETE /v1/account/deletion`, por IP. */
  cancelPerIp: { max: number; windowMs: number };
  /** `GET /v1/account/export` e `PATCH /v1/account/profile`, por IP (o limite por usuario fica nas guardas). */
  exportPerIp: { max: number; windowMs: number };
  profilePerIp: { max: number; windowMs: number };
}

export const DEFAULT_ACCOUNT_LIMITS: AccountLimits = {
  requestPerIp: { max: 10, windowMs: 60 * 60 * 1000 },
  cancelPerIp: { max: 20, windowMs: 15 * 60 * 1000 },
  exportPerIp: { max: 20, windowMs: 60 * 60 * 1000 },
  profilePerIp: { max: 60, windowMs: 60 * 60 * 1000 },
};

/** Exportacao e pesada (varias leituras): 5 por hora por usuario. Correcao de perfil: 30 por hora. */
export const EXPORT_PER_USER = { max: 5, windowMs: 60 * 60 * 1000 };
export const PROFILE_PER_USER = { max: 30, windowMs: 60 * 60 * 1000 };

/** Limite por usuario do pedido de exclusao (ADR-0007: 5/hora); usado pelo app.ts ao criar a guarda. */
export const DELETION_REQUEST_PER_USER = { max: 5, windowMs: 60 * 60 * 1000 };

export interface AccountRoutesOptions {
  account: AccountService;
  limits: AccountLimits;
  /** Guarda de sessao com o limite por usuario, para `preParsing` do POST. */
  requestGuard: UserHook;
  exportGuard: UserHook;
  profileGuard: UserHook;
  /** Limitador de falhas por e-mail COMPARTILHADO com o login (N5): mesmo orcamento, sem somar tentativas. */
  failuresPerEmail: AttemptLimiter;
}

const emailKey = (email: string) => createHash('sha256').update(email).digest('hex');
const rateLimitConfig = (l: { max: number; windowMs: number }) => ({
  rateLimit: { max: l.max, timeWindow: l.windowMs },
});

/** Registrar DENTRO do escopo `/v1` do app.ts (credencial + checagem de origem). */
export function accountRoutes(app: FastifyInstance, opts: AccountRoutesOptions): void {
  const { account, limits } = opts;
  const { failuresPerEmail } = opts;

  app.post(
    '/v1/account/deletion',
    { config: rateLimitConfig(limits.requestPerIp), preParsing: [opts.requestGuard] },
    async (req, reply) => {
      const body = DeletionRequestSchema.parse(req.body);
      const kind = req.credential.via === 'bearer' ? 'native' : 'web';
      try {
        const out = await account.requestDeletion(req.authUser, body, originOf(req), kind);
        req.log.info(
          { userId: req.authUser.id, immediate: out.immediate },
          'account.deletion.scheduled',
        );
        // Sessoes revogadas: o cookie do navegador nao serve mais.
        if (req.credential.via === 'cookie') clearSessionCookie(reply);
        return DeletionScheduledResponseSchema.parse({
          status: 'scheduled',
          scheduledFor: out.scheduledFor.toISOString(),
          immediate: out.immediate,
        });
      } catch (err) {
        if (err instanceof AppError) {
          req.log.warn({ code: err.code, userId: req.authUser.id }, 'account.deletion.failed');
        }
        throw err;
      }
    },
  );

  app.get(
    '/v1/account/export',
    { config: rateLimitConfig(limits.exportPerIp), preParsing: [opts.exportGuard] },
    async (req, reply) => {
      const kind = req.credential.via === 'bearer' ? 'native' : 'web';
      const out = AccountExportSchema.parse(
        await account.exportData(req.authUser, originOf(req), kind),
      );
      req.log.info(
        { userId: req.authUser.id, events: out.progress.events.length },
        'account.export.generated',
      );
      void reply.header('cache-control', 'no-store');
      void reply.header(
        'content-disposition',
        `attachment; filename="cifrai-meus-dados-${out.exportedAt.slice(0, 10)}.json"`,
      );
      return out;
    },
  );

  app.patch(
    '/v1/account/profile',
    { config: rateLimitConfig(limits.profilePerIp), preParsing: [opts.profileGuard] },
    async (req, reply) => {
      const patch = ProfileUpdateRequestSchema.parse(req.body);
      const kind = req.credential.via === 'bearer' ? 'native' : 'web';
      const out = await account.updateProfile(req.authUser, patch, originOf(req), kind);
      req.log.info({ userId: req.authUser.id, fields: out.changed }, 'account.profile.updated');
      void reply.header('cache-control', 'no-store');
      return ProfileUpdateResponseSchema.parse({ user: out.user });
    },
  );

  app.delete(
    '/v1/account/deletion',
    { config: rateLimitConfig(limits.cancelPerIp) },
    async (req, reply) => {
      const body = DeletionCancelRequestSchema.parse(req.body);
      const key = body.email ? emailKey(body.email) : null;
      if (key) {
        const slot = failuresPerEmail.take(key);
        if (!slot.allowed) {
          void reply.header('retry-after', String(slot.retryAfterSec));
          throw new AppError(
            429,
            'RATE_LIMITED',
            'Muitas tentativas. Aguarde um pouco e tente de novo.',
          );
        }
      }
      const kind = req.credential.via === 'bearer' ? 'native' : 'web';
      try {
        await account.cancelDeletion(body, originOf(req), kind);
        if (key) failuresPerEmail.refund(key);
        req.log.info('account.deletion.cancelled');
        return DeletionCancelledResponseSchema.parse({ status: 'cancelled' });
      } catch (err) {
        if (!(err instanceof AppError && err.code === 'INVALID_CREDENTIALS') && key) {
          failuresPerEmail.refund(key);
        }
        if (err instanceof AppError)
          req.log.warn({ code: err.code }, 'account.deletion.cancel.failed');
        throw err;
      }
    },
  );
}
