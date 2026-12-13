import { createHash } from 'node:crypto';
import {
  AuthSessionResponseSchema,
  GoogleAuthResponseSchema,
  GoogleCompleteRequestSchema,
  GoogleLoginRequestSchema,
  ProvidersResponseSchema,
  LoginRequestSchema,
  MeResponseSchema,
  RegisterRequestSchema,
  type AuthSessionResponse,
} from '@cifrai/shared';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { originOf } from '../activity/origin.js';
import { AttemptLimiter } from '../auth/attempt-limiter.js';
import { SESSION_COOKIE, type Credential } from '../auth/csrf.js';
import type { AuthenticatedSession, AuthService, IssuedSession } from '../auth/service.js';
import { AppError } from '../errors.js';

export { SESSION_COOKIE };

export interface AuthLimits {
  registerPerIp: { max: number; windowMs: number };
  loginPerIp: { max: number; windowMs: number };
  mePerIp: { max: number; windowMs: number };
  logoutPerIp: { max: number; windowMs: number };
  /** `POST /v1/auth/google` e `/google/complete` (por IP). */
  googlePerIp: { max: number; windowMs: number };
  providersPerIp: { max: number; windowMs: number };
  /** Falhas de login por e-mail (so tentativas erradas contam). */
  loginFailuresPerEmail: { max: number; windowMs: number };
}

export const DEFAULT_AUTH_LIMITS: AuthLimits = {
  registerPerIp: { max: 10, windowMs: 60 * 60 * 1000 },
  loginPerIp: { max: 20, windowMs: 15 * 60 * 1000 },
  mePerIp: { max: 120, windowMs: 60 * 1000 },
  logoutPerIp: { max: 30, windowMs: 60 * 1000 },
  googlePerIp: { max: 20, windowMs: 15 * 60 * 1000 },
  providersPerIp: { max: 60, windowMs: 60 * 1000 },
  loginFailuresPerEmail: { max: 8, windowMs: 15 * 60 * 1000 },
};

export interface AuthRoutesOptions {
  auth: AuthService;
  limits: AuthLimits;
  /** Client ID publico do Google; ausente = login Google desligado (`providers.google = null`). */
  googleClientId?: string | undefined;
  /** Epoca do progresso do usuario (ADR-0007) para `GET /v1/auth/me`; ausente = 0. */
  progressEpoch?: ((userId: string) => Promise<number>) | undefined;
  /** Limitador de falhas por e-mail; o app o compartilha com o cancelamento da exclusao (N5). */
  failuresPerEmail?: AttemptLimiter;
}

export function setSessionCookie(reply: FastifyReply, token: string, expiresAt: Date): void {
  void reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
  });
}

export const clearSessionCookie = (reply: FastifyReply): void => {
  void reply.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/',
  });
};

/** Codigos 403 de conta bloqueada: a sessao do navegador nao serve mais, o cookie sai junto com a resposta. */
const BLOCKED_ACCOUNT_CODES = new Set(['ACCOUNT_DISABLED', 'ACCOUNT_PENDING_DELETION']);

/**
 * Autentica a credencial da requisicao (me e guard). 401 se invalida/expirada; 403 `ACCOUNT_*` se a conta foi
 * desativada ou esta em exclusao (cookie limpo nos dois casos).
 */
export async function authenticateCredential(
  auth: AuthService,
  cred: Credential,
  reply: FastifyReply,
): Promise<AuthenticatedSession> {
  let session: AuthenticatedSession | null;
  try {
    session = cred.via !== 'none' && cred.token ? await auth.authenticate(cred.token) : null;
  } catch (err) {
    if (err instanceof AppError && BLOCKED_ACCOUNT_CODES.has(err.code) && cred.via === 'cookie') {
      clearSessionCookie(reply);
    }
    throw err;
  }
  if (!session) {
    if (cred.via === 'cookie') clearSessionCookie(reply);
    throw new AppError(401, 'UNAUTHORIZED', 'Sessao invalida ou expirada.');
  }
  return session;
}

function respondIssued(
  reply: FastifyReply,
  issued: IssuedSession,
  status: number,
  /** Rotas do Google devolvem a uniao discriminada (`status: 'authenticated'`). */
  googleStatus?: 'authenticated',
) {
  const body: AuthSessionResponse = {
    user: issued.user,
    expiresAt: issued.expiresAt.toISOString(),
    ...(issued.delivery === 'token' ? { sessionToken: issued.token } : {}),
  };
  // Valida antes de qualquer efeito colateral: resposta invalida nao pode deixar cookie setado.
  const payload = googleStatus
    ? GoogleAuthResponseSchema.parse({ status: googleStatus, ...body })
    : AuthSessionResponseSchema.parse(body);
  if (issued.delivery === 'cookie') setSessionCookie(reply, issued.token, issued.expiresAt);
  return reply.status(status).send(payload);
}

/** Chave por e-mail sem guardar o e-mail em claro na memoria do limitador nem em logs. */
const emailKey = (email: string) => createHash('sha256').update(email).digest('hex');

export function authRoutes(app: FastifyInstance, opts: AuthRoutesOptions): void {
  const { auth, limits } = opts;
  const progressEpoch = opts.progressEpoch ?? (() => Promise.resolve(0));
  const rateLimitConfig = (l: { max: number; windowMs: number }) => ({
    rateLimit: { max: l.max, timeWindow: l.windowMs },
  });
  const failuresPerEmail =
    opts.failuresPerEmail ??
    new AttemptLimiter({
      max: limits.loginFailuresPerEmail.max,
      windowMs: limits.loginFailuresPerEmail.windowMs,
    });

  app.addHook('onRequest', async (_req, reply) => {
    void reply.header('cache-control', 'no-store');
  });

  app.post(
    '/v1/auth/register',
    { config: rateLimitConfig(limits.registerPerIp) },
    async (req, reply) => {
      const body = RegisterRequestSchema.parse(req.body);
      const issued = await auth.register(body, originOf(req));
      req.log.info({ userId: issued.user.id, delivery: issued.delivery }, 'auth.register');
      return respondIssued(reply, issued, 201);
    },
  );

  app.post('/v1/auth/login', { config: rateLimitConfig(limits.loginPerIp) }, async (req, reply) => {
    const body = LoginRequestSchema.parse(req.body);
    const key = emailKey(body.email);
    // Reserva a tentativa ANTES do verify (que e assincrono): requisicoes paralelas nao furam o limite.
    const slot = failuresPerEmail.take(key);
    if (!slot.allowed) {
      await auth.recordLoginRateLimited(originOf(req), body.delivery);
      void reply.header('retry-after', String(slot.retryAfterSec));
      throw new AppError(
        429,
        'RATE_LIMITED',
        'Muitas tentativas. Aguarde um pouco e tente de novo.',
      );
    }
    const previous = req.credential.via === 'cookie' ? req.credential.token : undefined;
    try {
      const issued = await auth.login(body, previous, originOf(req));
      failuresPerEmail.refund(key);
      req.log.info({ userId: issued.user.id, delivery: issued.delivery }, 'auth.login');
      return respondIssued(reply, issued, 200);
    } catch (err) {
      if (err instanceof AppError && err.code === 'INVALID_CREDENTIALS') {
        req.log.warn({ code: err.code }, 'auth.login.failed');
      } else {
        // Falha que nao e senha errada (ex.: banco fora) nao pode consumir o limite do usuario.
        failuresPerEmail.refund(key);
      }
      throw err;
    }
  });

  app.get('/v1/auth/providers', { config: rateLimitConfig(limits.providersPerIp) }, async () =>
    ProvidersResponseSchema.parse({
      google: opts.googleClientId ? { clientId: opts.googleClientId } : null,
    }),
  );

  app.post(
    '/v1/auth/google',
    { config: rateLimitConfig(limits.googlePerIp) },
    async (req, reply) => {
      const body = GoogleLoginRequestSchema.parse(req.body);
      const previous = req.credential.via === 'cookie' ? req.credential.token : undefined;
      try {
        const result = await auth.googleLogin(body, previous, originOf(req));
        if (result.status === 'signup_required') {
          return reply.status(200).send(
            GoogleAuthResponseSchema.parse({
              status: 'signup_required',
              signupToken: result.signupToken,
              profile: result.profile,
            }),
          );
        }
        req.log.info({ userId: result.issued.user.id, delivery: body.delivery }, 'auth.google');
        return respondIssued(reply, result.issued, 200, 'authenticated');
      } catch (err) {
        if (err instanceof AppError) req.log.warn({ code: err.code }, 'auth.google.failed');
        throw err;
      }
    },
  );

  app.post(
    '/v1/auth/google/complete',
    { config: rateLimitConfig(limits.googlePerIp) },
    async (req, reply) => {
      const body = GoogleCompleteRequestSchema.parse(req.body);
      try {
        const issued = await auth.googleComplete(body, originOf(req));
        req.log.info({ userId: issued.user.id, delivery: issued.delivery }, 'auth.google.complete');
        return respondIssued(reply, issued, 201, 'authenticated');
      } catch (err) {
        if (err instanceof AppError)
          req.log.warn({ code: err.code }, 'auth.google.complete.failed');
        throw err;
      }
    },
  );

  app.get('/v1/auth/me', { config: rateLimitConfig(limits.mePerIp) }, async (req, reply) => {
    const cred = req.credential;
    const session = await authenticateCredential(auth, cred, reply);
    const body = MeResponseSchema.parse({
      user: session.user,
      progressEpoch: await progressEpoch(session.user.id),
    });
    if (session.refreshed && cred.via === 'cookie') {
      setSessionCookie(reply, cred.token, session.expiresAt);
    }
    return body;
  });

  app.post(
    '/v1/auth/logout',
    { config: rateLimitConfig(limits.logoutPerIp) },
    async (req, reply) => {
      const cred = req.credential;
      if (cred.via !== 'none' && cred.token) {
        await auth.logout(cred.token, originOf(req), cred.via === 'bearer' ? 'native' : 'web');
      }
      if (cred.via === 'cookie') clearSessionCookie(reply);
      return reply.status(204).send();
    },
  );
}
