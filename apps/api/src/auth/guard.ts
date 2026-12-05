import type { AuthUser } from '@cifrai/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../errors.js';
import { clearSessionCookie, setSessionCookie } from '../routes/auth.js';
import { AttemptLimiter } from './attempt-limiter.js';
import type { AuthService } from './service.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Preenchido pelo hook de `requireUser`; so existe nas rotas que o usam (escopo `/v1`). */
    authUser: AuthUser;
  }
}

export type UserHook = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * Exige sessao valida (cookie ou Bearer, extraidos por `registerCredentials`) e, opcionalmente,
 * aplica um limite por usuario. Devolve o hook para usar em `preParsing` (POST: nega antes de ler o
 * corpo) ou `preValidation` (GET). Chamar uma vez por escopo.
 */
export function registerUserGuard(
  scope: FastifyInstance,
  auth: AuthService,
): (perUser?: { max: number; windowMs: number }) => UserHook {
  scope.decorateRequest('authUser', null as never);
  return (perUser) => {
    const limiter = perUser ? new AttemptLimiter(perUser) : null;
    return async (req, reply) => {
      const cred = req.credential;
      const session =
        cred.via !== 'none' && cred.token ? await auth.authenticate(cred.token) : null;
      if (!session) {
        if (cred.via === 'cookie') clearSessionCookie(reply);
        throw new AppError(401, 'UNAUTHORIZED', 'Sessao invalida ou expirada.');
      }
      if (session.refreshed && cred.via === 'cookie') {
        setSessionCookie(reply, cred.token, session.expiresAt);
      }
      if (limiter) {
        const slot = limiter.take(session.user.id);
        if (!slot.allowed) {
          void reply.header('retry-after', String(slot.retryAfterSec));
          throw new AppError(
            429,
            'RATE_LIMITED',
            'Muitas requisicoes. Aguarde um pouco e tente de novo.',
          );
        }
      }
      req.authUser = session.user;
    };
  };
}
