import {
  ADMIN_STEPUP_WINDOW_SECONDS,
  AdminHealthResponseSchema,
  AdminLoginRequestSchema,
  AdminLoginResponseSchema,
  AdminMeResponseSchema,
  AdminStepUpRequestSchema,
  AdminStepUpResponseSchema,
} from '@cifrai/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { originOf } from '../activity/origin.js';
import { AppError, errorBody } from '../errors.js';
import type { AccessVerifier } from './access.js';
import { registerActionRoutes } from './action-routes.js';
import { registerReadRoutes } from './read-routes.js';
import type { AdminAuthService, AdminPrincipal } from './service.js';
import type { AdminRequestContext } from './types.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Preenchido por `authenticate`; so existe nas rotas do plugin admin que o usam. */
    admin: AdminPrincipal;
    /** Token de sessao admin (cookie) da requisicao autenticada; nunca logar. */
    adminToken: string;
  }
}

export const ADMIN_COOKIE_PROD = '__Host-cifrai_adm';
export const ADMIN_COOKIE_DEV = 'cifrai_adm_dev';
export const ADMIN_PREFIX = '/admin-api';
export const CSRF_HEADER = 'x-csrf-token';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const BODY_LIMIT = 4 * 1024;

export interface AdminPluginOptions {
  /** Origem exata do admin: unica aceita em `Host` (outra origem recebe 404) e em `Origin` dos metodos nao seguros. */
  origin: string;
  /** Dev/test sobre http: cookie sem `__Host-`/Secure. Nunca em producao (a config recusa). */
  insecureDevCookie: boolean;
  service: AdminAuthService;
  /** Presente = toda rota exige `Cf-Access-Jwt-Assertion` valido (obrigatorio em producao). */
  accessVerifier?: AccessVerifier | undefined;
  loginPerIp?: { max: number; windowMs: number };
  /** Limite por IP das acoes destrutivas (alem do limite por administrador do servico). */
  actionsPerIp?: { max: number; windowMs: number };
}

const DEFAULT_ACTIONS_PER_IP = { max: 30, windowMs: 60 * 1000 };

const DEFAULT_LOGIN_PER_IP = { max: 5, windowMs: 15 * 60 * 1000 };
const rl = (l: { max: number; windowMs: number }) => ({
  rateLimit: { max: l.max, timeWindow: l.windowMs },
});

/**
 * Guarda reutilizavel das acoes destrutivas (F1-26.6b): usar em `onRequest: [authenticate, requireStepUp]` DEPOIS de
 * autenticar. Sem step-up de ate 5 min: 403 STEP_UP_REQUIRED. O banco reconfere (`int_guard`) e audita a recusa.
 */
export function createRequireStepUp(service: AdminAuthService) {
  return async (req: FastifyRequest): Promise<void> => {
    if (!service.isStepUpActive(req.admin)) {
      throw new AppError(403, 'STEP_UP_REQUIRED', 'Confirme com um novo codigo do autenticador.');
    }
  };
}

export const adminContext = (req: FastifyRequest): AdminRequestContext => {
  const o = originOf(req);
  return { requestId: req.id, ip: o.ip, userAgent: o.userAgent };
};

/** Registrar com `app.register(adminPlugin, { prefix: '/admin-api', ... })`; so se o admin estiver configurado. */
export async function adminPlugin(app: FastifyInstance, opts: AdminPluginOptions): Promise<void> {
  const { service } = opts;
  const originUrl = new URL(opts.origin);
  const cookieName = opts.insecureDevCookie ? ADMIN_COOKIE_DEV : ADMIN_COOKIE_PROD;
  const cookieBase = {
    httpOnly: true,
    secure: !opts.insecureDevCookie,
    sameSite: 'strict' as const,
    path: '/',
  };
  const clearCookie = (reply: FastifyReply) => void reply.clearCookie(cookieName, cookieBase);

  app.decorateRequest('admin', null as never);
  app.decorateRequest('adminToken', '');

  // Portao de toda requisicao do plugin, na ordem: host -> Cloudflare Access -> Origin -> tipo de conteudo.
  app.addHook('onRequest', async (req) => {
    // Outra origem (a do app) nao enxerga o admin: 404 igual ao de rota inexistente.
    if (req.headers.host !== originUrl.host) {
      throw new AppError(404, 'NOT_FOUND', 'Rota inexistente.');
    }
    if (opts.accessVerifier) {
      const jwt = req.headers['cf-access-jwt-assertion'];
      if (typeof jwt !== 'string' || jwt === '' || !(await opts.accessVerifier(jwt))) {
        throw new AppError(403, 'ACCESS_DENIED', 'Acesso negado.');
      }
    }
    if (!SAFE_METHODS.has(req.method)) {
      // Sem Origin (ou outra origem) = recusa; navegadores sempre enviam Origin em POST.
      if (req.headers.origin !== opts.origin) {
        throw new AppError(403, 'CSRF_REJECTED', 'Origem da requisicao nao permitida.');
      }
      const ct = req.headers['content-type'];
      if (ct !== undefined && !/^application\/json\s*(;|$)/i.test(ct)) {
        throw new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use application/json.');
      }
    }
  });

  app.addHook('onSend', async (_req, reply) => {
    void reply.header('x-robots-tag', 'noindex, nofollow');
    void reply.header('cache-control', 'no-store');
    void reply.header('permissions-policy', '');
    void reply.header('cross-origin-opener-policy', 'same-origin');
  });

  app.setNotFoundHandler((_req, reply) => {
    void reply.status(404).send(errorBody('NOT_FOUND', 'Rota inexistente.'));
  });

  /** Sessao (cookie) + limite por sessao + CSRF nos metodos nao seguros. 401 limpa o cookie. */
  const authenticate = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const token = req.cookies?.[cookieName];
    const principal =
      token && /^[A-Za-z0-9_-]{20,128}$/.test(token) ? await service.authenticate(token) : null;
    if (!token || !principal) {
      if (token) clearCookie(reply);
      throw new AppError(401, 'UNAUTHORIZED', 'Sessao invalida ou expirada.');
    }
    const slot = service.sessionLimiter.take(principal.sessionId);
    if (!slot.allowed) {
      void reply.header('retry-after', String(slot.retryAfterSec));
      throw new AppError(429, 'RATE_LIMITED', 'Muitas requisicoes. Aguarde um pouco.');
    }
    if (!SAFE_METHODS.has(req.method) && !service.isCsrfValid(token, req.headers[CSRF_HEADER])) {
      throw new AppError(403, 'CSRF_REJECTED', 'Token CSRF ausente ou invalido.');
    }
    req.admin = principal;
    req.adminToken = token;
  };

  app.get('/health', { config: rl({ max: 60, windowMs: 60_000 }) }, async () =>
    AdminHealthResponseSchema.parse({ status: 'ok' }),
  );

  app.post(
    '/auth/login',
    { bodyLimit: BODY_LIMIT, config: rl(opts.loginPerIp ?? DEFAULT_LOGIN_PER_IP) },
    async (req, reply) => {
      const body = AdminLoginRequestSchema.parse(req.body);
      const issued = await service.login(body, adminContext(req));
      // Cookie de sessao (sem expires/maxAge): fechar o navegador encerra; o teto de 8 h vale no servidor (B10).
      void reply.setCookie(cookieName, issued.token, cookieBase);
      req.log.info('admin.login.ok');
      return AdminLoginResponseSchema.parse({
        csrfToken: issued.csrfToken,
        idleExpiresAt: issued.idleExpiresAt.toISOString(),
        absoluteExpiresAt: issued.absoluteExpiresAt.toISOString(),
      });
    },
  );

  app.post(
    '/auth/logout',
    { bodyLimit: BODY_LIMIT, onRequest: [authenticate] },
    async (req, reply) => {
      await service.logout(req.admin, adminContext(req));
      clearCookie(reply);
      return reply.status(204).send();
    },
  );

  app.post('/auth/stepup', { bodyLimit: BODY_LIMIT, onRequest: [authenticate] }, async (req) => {
    const body = AdminStepUpRequestSchema.parse(req.body);
    const until = await service.stepUp(req.admin, body.code, adminContext(req));
    return AdminStepUpResponseSchema.parse({ stepUpUntil: until.toISOString() });
  });

  app.get('/me', { onRequest: [authenticate] }, async (req, reply) => {
    const p = req.admin;
    const admin = await service.me(p, adminContext(req));
    if (!admin) {
      clearCookie(reply);
      throw new AppError(401, 'UNAUTHORIZED', 'Sessao invalida ou expirada.');
    }
    const active = service.isStepUpActive(p);
    return AdminMeResponseSchema.parse({
      admin: { id: p.adminId, email: admin.email, role: admin.role },
      csrfToken: service.csrfTokenFor(req.adminToken),
      session: {
        idleExpiresAt: p.idleExpiresAt.toISOString(),
        absoluteExpiresAt: p.absoluteExpiresAt.toISOString(),
      },
      stepUp: {
        active,
        until:
          active && p.stepupAt
            ? new Date(p.stepupAt.getTime() + ADMIN_STEPUP_WINDOW_SECONDS * 1000).toISOString()
            : null,
      },
    });
  });

  const actor = (req: FastifyRequest) => ({
    adminId: req.admin.adminId,
    sessionId: req.admin.sessionId,
    ctx: adminContext(req),
  });

  registerReadRoutes(app, {
    reads: service.reads,
    authenticate: authenticate as never,
    actor,
    now: service.now,
  });

  registerActionRoutes(app, {
    service,
    authenticate: authenticate as never,
    requireStepUp: createRequireStepUp(service) as never,
    actor,
    ipLimit: opts.actionsPerIp ?? DEFAULT_ACTIONS_PER_IP,
  });
}
