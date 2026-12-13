import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { createCloudflareAccessVerifier, type AccessVerifier } from './admin/access.js';
import type { AdminConfig } from './admin/config.js';
import { ADMIN_PREFIX, adminPlugin } from './admin/plugin.js';
import { AdminAuthService, type AdminLimits } from './admin/service.js';
import type { AdminStore } from './admin/types.js';
import { UsedTokenCache, withSingleUseReauth } from './auth/single-use-tokens.js';
import { AttemptLimiter } from './auth/attempt-limiter.js';
import { AccountService } from './account/service.js';
import { createSafeActivityLog } from './activity/safe.js';
import type { ActivityLog } from './activity/types.js';
import { registerCredentials } from './auth/csrf.js';
import { createGoogleVerifier, type GoogleVerifier } from './auth/google.js';
import { registerUserGuard } from './auth/guard.js';
import { createArgon2Hasher, type PasswordHasher } from './auth/password.js';
import { AuthService } from './auth/service.js';
import { DEFAULT_HTTP_CONFIG, DEFAULT_PROGRESS_CONFIG, type AppConfig } from './config.js';
import { emptyCatalog, type ContentCatalog } from './content/catalog.js';
import { mapDatabaseError } from './db/errors.js';
import type { Database } from './db/postgres.js';
import { AppError, codeForStatus, errorBody } from './errors.js';
import { serializeError, serializeRequest } from './log-serializers.js';
import { registerNulGuard } from './nul-guard.js';
import { ProgressService } from './progress/service.js';
import type { ProgressStore } from './progress/types.js';
import { createPostgresActivityLog } from './repositories/activity-repository.js';
import { createPostgresAccountStore } from './repositories/account-repository.js';
import { createPostgresAuthStore } from './repositories/auth-repository.js';
import { createPostgresProgressStore } from './repositories/progress-repository.js';
import {
  DEFAULT_ACCOUNT_LIMITS,
  DELETION_REQUEST_PER_USER,
  EXPORT_PER_USER,
  PROFILE_PER_USER,
  accountRoutes,
  type AccountLimits,
} from './routes/account.js';
import { DEFAULT_AUTH_LIMITS, authRoutes, type AuthLimits } from './routes/auth.js';
import { progressRoutes } from './routes/progress.js';

export interface BuildAppOptions {
  config: Pick<
    AppConfig,
    'logLevel' | 'readyTimeoutMs' | 'sessionSecret' | 'trustProxy' | 'allowedOrigins'
  > &
    Partial<Pick<AppConfig, 'progress' | 'googleClientId' | 'http'>>;
  db: Database;
  /** Injeta um servico de autenticacao pronto (testes de rota sem banco). */
  authService?: AuthService;
  authLimits?: AuthLimits;
  accountLimits?: AccountLimits;
  /** Injeta o AccountService (testes sem banco). */
  accountService?: AccountService;
  /** Substitui o verificador de ID token do Google (testes sem rede). Exige `config.googleClientId`. */
  googleVerifier?: GoogleVerifier;
  /** Catalogo de conteudo (padrao: vazio; o server.ts carrega de packages/content). */
  catalog?: ContentCatalog;
  /** Substitui o registro de user_auth_events/sync_batches (testes sem banco); sempre embrulhado em fail-open. */
  activityLog?: ActivityLog;
  /** Injeta o store de progresso (testes sem banco). */
  progressStore?: ProgressStore;
  /** Substitui o relogio do servico de progresso (testes de tempo). */
  now?: () => Date;
  /**
   * Plugin `/admin-api` (ADR-0007). Ausente = rota inexistente (desligado por padrao). O `store` precisa usar o pool do
   * papel `cifrai_backoffice`, nunca o `db` do app (o `server.ts` cria o pool proprio).
   */
  admin?: {
    config: Pick<
      AdminConfig,
      'origin' | 'sessionSecret' | 'totpKey' | 'insecureDevCookie' | 'cloudflareAccess'
    >;
    store: AdminStore;
    /** Substitui o argon2 (testes rapidos). */
    hasher?: PasswordHasher;
    /** Substitui a validacao do JWT do Cloudflare Access (testes sem rede). */
    accessVerifier?: AccessVerifier;
    limits?: AdminLimits;
    loginPerIp?: { max: number; windowMs: number };
    actionsPerIp?: { max: number; windowMs: number };
    now?: () => number;
  };
  /** Silencia ou redireciona os logs (testes). */
  logStream?: Writable;
  silent?: boolean;
}

/** Sucesso do /ready reaproveitado por este tempo (falhas nunca sao cacheadas). */
const READY_CACHE_MS = 1000;

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.token',
  '*.sessionToken',
  '*.credential',
  '*.signupToken',
  'req.headers["x-forwarded-for"]',
];

export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const { config, db } = opts;
  const http = config.http ?? DEFAULT_HTTP_CONFIG;
  const app = Fastify({
    requestTimeout: http.requestTimeoutMs,
    keepAliveTimeout: http.keepAliveTimeoutMs,
    connectionTimeout: http.connectionTimeoutMs,
    logger: {
      level: opts.silent ? 'silent' : config.logLevel,
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      serializers: { err: serializeError, req: serializeRequest },
      ...(opts.logStream ? { stream: opts.logStream } : {}),
    },
    genReqId: () => randomUUID(),
    requestIdLogLabel: 'requestId',
    bodyLimit: 100 * 1024,
    trustProxy: config.trustProxy,
    disableRequestLogging: false,
  });

  // headersTimeout nao e opcao do Fastify: vai direto no http.Server (precisa ser <= requestTimeout; validado no config).
  app.server.headersTimeout = http.headersTimeoutMs;

  // H8: teto global por IP somando TODAS as rotas (o @fastify/rate-limit conta por rota). Roda antes de tudo.
  const globalLimiter = new AttemptLimiter({ max: http.globalRatePerIpPerMin, windowMs: 60_000 });
  app.addHook('onRequest', async (req, reply) => {
    const slot = globalLimiter.take(req.ip);
    if (!slot.allowed) {
      void reply.header('retry-after', String(slot.retryAfterSec));
      throw new AppError(
        429,
        'RATE_LIMITED',
        'Muitas requisicoes. Aguarde um pouco e tente de novo.',
      );
    }
  });

  app.addHook('onSend', async (req, reply) => {
    void reply.header('x-request-id', req.id);
    // API JSON: nada deve ser interpretado como pagina nem embutido em frame.
    void reply.header('x-content-type-options', 'nosniff');
    void reply.header('referrer-policy', 'no-referrer');
    void reply.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    void reply.header('cross-origin-resource-policy', 'same-origin');
  });

  app.setNotFoundHandler((_req, reply) => {
    void reply.status(404).send(errorBody('NOT_FOUND', 'Rota inexistente.'));
  });

  app.setErrorHandler((err: FastifyError | Error, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Dados invalidos.',
          details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }
    if (err instanceof AppError) {
      if (err.retryAfterSeconds !== undefined) {
        void reply.header('retry-after', String(err.retryAfterSeconds));
      }
      return reply.status(err.statusCode).send(errorBody(err.code, err.message, err.details));
    }
    const dbErr = mapDatabaseError(err);
    if (dbErr) {
      req.log.error({ err }, 'database unavailable');
      if (dbErr.retryAfterSeconds !== undefined) {
        void reply.header('retry-after', String(dbErr.retryAfterSeconds));
      }
      return reply.status(dbErr.statusCode).send(errorBody(dbErr.code, dbErr.message));
    }
    const status = (err as FastifyError).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      // Erros de cliente do Fastify (JSON malformado, payload grande...): mensagem generica.
      req.log.warn({ code: (err as FastifyError).code }, 'client error');
      return reply.status(status).send(errorBody(codeForStatus(status), 'Requisicao invalida.'));
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send(errorBody('INTERNAL_ERROR', 'Erro interno do servidor.'));
  });

  registerNulGuard(app);
  await app.register(cookie);
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: () =>
      new AppError(429, 'RATE_LIMITED', 'Muitas tentativas. Aguarde um pouco e tente de novo.'),
  });
  const activity = createSafeActivityLog(
    opts.activityLog ?? createPostgresActivityLog(db),
    app.log,
  );
  const rawGoogleVerifier =
    opts.googleVerifier ??
    (config.googleClientId ? createGoogleVerifier({ clientId: config.googleClientId }) : undefined);
  // N6: token do login e token ja usado numa reautenticacao nao servem de novo (cache em memoria, replica unica).
  const googleVerifier = rawGoogleVerifier
    ? withSingleUseReauth(rawGoogleVerifier, new UsedTokenCache())
    : undefined;
  const auth =
    opts.authService ??
    new AuthService({
      store: createPostgresAuthStore(db),
      hasher: createArgon2Hasher(),
      sessionSecret: config.sessionSecret,
      activity,
      ...(googleVerifier ? { googleVerifier } : {}),
    });
  // Escopo unico de /v1: credencial + CSRF/Origin valem para toda rota registrada aqui dentro.
  await app.register(async (v1) => {
    registerCredentials(v1, { allowedOrigins: config.allowedOrigins });
    const cfg = config.progress ?? DEFAULT_PROGRESS_CONFIG;
    const catalog = opts.catalog ?? emptyCatalog();
    const progress = new ProgressService({
      store: opts.progressStore ?? createPostgresProgressStore(db),
      catalog,
      rules: {
        streakBackfillDays: cfg.streakBackfillDays,
        guestClaimMaxAgeDays: cfg.guestClaimMaxAgeDays,
      },
      limits: {
        dailyEventQuota: cfg.dailyEventQuota,
        maxGuestClaimsPerUser: cfg.maxGuestClaimsPerUser,
      },
      ...(opts.now ? { now: opts.now } : {}),
    });
    // N5: o cancelamento da exclusao gasta o MESMO orcamento de falhas por e-mail do login.
    const loginFailuresPerEmail = new AttemptLimiter({
      max: (opts.authLimits ?? DEFAULT_AUTH_LIMITS).loginFailuresPerEmail.max,
      windowMs: (opts.authLimits ?? DEFAULT_AUTH_LIMITS).loginFailuresPerEmail.windowMs,
    });
    authRoutes(v1, {
      auth,
      failuresPerEmail: loginFailuresPerEmail,
      limits: opts.authLimits ?? DEFAULT_AUTH_LIMITS,
      googleClientId: googleVerifier ? config.googleClientId : undefined,
      progressEpoch: (userId) => progress.progressEpoch(userId),
    });

    const guard = registerUserGuard(v1, auth);
    const account =
      opts.accountService ??
      new AccountService({
        auth: createPostgresAuthStore(db),
        store: createPostgresAccountStore(db),
        hasher: createArgon2Hasher(),
        googleVerifier,
        activity,
      });
    accountRoutes(v1, {
      account,
      limits: opts.accountLimits ?? DEFAULT_ACCOUNT_LIMITS,
      failuresPerEmail: loginFailuresPerEmail,
      requestGuard: guard(DELETION_REQUEST_PER_USER),
      exportGuard: guard(EXPORT_PER_USER),
      profileGuard: guard(PROFILE_PER_USER),
    });
    progressRoutes(v1, {
      progress,
      catalog,
      activity,
      syncGuard: guard({ max: cfg.syncPerUserPerMin, windowMs: 60_000 }),
      readGuard: guard(),
      limits: {
        syncPerIpPerMin: cfg.syncPerIpPerMin,
        syncPerUserPerMin: cfg.syncPerUserPerMin,
        readPerIpPerMin: 120,
      },
    });
  });

  if (opts.admin) {
    const a = opts.admin;
    if (!a.config.insecureDevCookie && !a.config.origin.startsWith('https://')) {
      throw new Error('admin: ADMIN_ORIGIN precisa ser https (http so com a flag de dev)');
    }
    const accessVerifier =
      a.accessVerifier ??
      (a.config.cloudflareAccess
        ? createCloudflareAccessVerifier(a.config.cloudflareAccess)
        : undefined);
    const service = new AdminAuthService({
      store: a.store,
      hasher: a.hasher ?? createArgon2Hasher(),
      sessionSecret: a.config.sessionSecret,
      totpKey: a.config.totpKey,
      ...(a.limits ? { limits: a.limits } : {}),
      ...(a.now ? { now: a.now } : {}),
      log: app.log,
    });
    await app.register(adminPlugin, {
      prefix: ADMIN_PREFIX,
      origin: a.config.origin,
      insecureDevCookie: a.config.insecureDevCookie,
      service,
      accessVerifier,
      ...(a.loginPerIp ? { loginPerIp: a.loginPerIp } : {}),
      ...(a.actionsPerIp ? { actionsPerIp: a.actionsPerIp } : {}),
    });
  }

  app.get(
    '/health',
    { config: { rateLimit: { max: http.healthRatePerIpPerMin, timeWindow: 60_000 } } },
    async () => ({ status: 'ok' }),
  );

  // H8: no maximo UM ping em voo e o resultado vale READY_CACHE_MS; mesmo sem limite por IP o banco recebe poucas consultas.
  let readyInFlight: Promise<void> | null = null;
  let readyOkUntil = 0;
  const checkReady = async (): Promise<void> => {
    if (Date.now() < readyOkUntil) return;
    readyInFlight ??= (async () => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ready timeout')), config.readyTimeoutMs);
      });
      try {
        await Promise.race([db.ping(config.readyTimeoutMs), timeout]);
        readyOkUntil = Date.now() + READY_CACHE_MS;
      } finally {
        clearTimeout(timer);
        readyInFlight = null;
      }
    })();
    await readyInFlight;
  };

  app.get(
    '/ready',
    { config: { rateLimit: { max: http.readyRatePerIpPerMin, timeWindow: 60_000 } } },
    async (req, reply) => {
      try {
        await checkReady();
        return { status: 'ready' };
      } catch (err) {
        req.log.error({ err }, 'readiness check failed');
        return reply.status(503).send(errorBody('NOT_READY', 'Servico indisponivel.'));
      }
    },
  );

  return app;
}
