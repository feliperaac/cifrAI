import {
  ADMIN_METRICS_MAX_DAYS,
  AdminAuthEventsResponseSchema,
  AdminMetricsQuerySchema,
  AdminMetricsResponseSchema,
  AdminPageQuerySchema,
  AdminProgressResetsResponseSchema,
  AdminSyncBatchesResponseSchema,
  AdminUserDetailSchema,
  AdminUserIdParamsSchema,
  AdminUserListQuerySchema,
  AdminUserListResponseSchema,
  AdminUserSessionsResponseSchema,
} from '@cifrai/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../errors.js';
import { InvalidCursorError, type AdminReadStore, type BoResult, type ReadActor } from './types.js';

type Guard = (req: FastifyRequest, reply: never) => Promise<void>;

/** `joao.silva@dominio.com` -> `j***@dominio.com`: o suficiente para reconhecer, sem entregar o endereco. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const DAY_MS = 86_400_000;
const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const NOT_FOUND = () => new AppError(404, 'NOT_FOUND', 'Usuario nao encontrado.');

/** Recusa do banco: sessao invalida = 401; qualquer outra (escopo, papel) = 403. */
function refuse(code: string): never {
  if (code === 'SESSION_INVALID') {
    throw new AppError(401, 'UNAUTHORIZED', 'Sessao invalida ou expirada.');
  }
  throw new AppError(403, 'FORBIDDEN', 'Operacao nao permitida.');
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof InvalidCursorError) {
      throw new AppError(400, 'INVALID_CURSOR', 'Cursor invalido.');
    }
    throw err;
  }
}

/**
 * Leituras do back-office (F1-26.6b), todas depois de `authenticate` (sessao + limite por sessao). Papel `viewer` ou
 * `owner`: ler nao exige step-up. Dado pessoal (detalhe e logs de um usuario) e auditado no banco antes de sair.
 */
export function registerReadRoutes(
  app: FastifyInstance,
  opts: {
    reads: AdminReadStore;
    authenticate: Guard;
    actor: (req: FastifyRequest) => ReadActor;
    now: () => number;
  },
): void {
  const { reads, authenticate, actor } = opts;
  const onRequest = [authenticate] as never;

  app.get('/users', { onRequest }, async (req) => {
    const q = AdminUserListQuerySchema.parse(req.query);
    const page = await guarded(() => reads.listUsers(q));
    return AdminUserListResponseSchema.parse({
      items: page.items.map((u) => ({
        id: u.id,
        emailMasked: maskEmail(u.email),
        status: u.status,
        hasPassword: u.hasPassword,
        hasGoogle: u.hasGoogle,
        createdAt: u.createdAt.toISOString(),
        xpTotal: u.xpTotal,
        streakCurrent: u.streakCurrent,
      })),
      nextCursor: page.nextCursor,
    });
  });

  app.get('/users/:id', { onRequest }, async (req) => {
    const { id } = AdminUserIdParamsSchema.parse(req.params);
    const r = await reads.userDetail(actor(req), id);
    if (r === null) throw NOT_FOUND();
    if (!r.ok) refuse(r.code);
    const u = r.user;
    return AdminUserDetailSchema.parse({
      id: u.id,
      email: u.email,
      displayName: u.displayName,
      status: u.status,
      hasPassword: u.hasPassword,
      hasGoogle: u.hasGoogle,
      ageBand: u.ageBand,
      guardianConsentAt: iso(u.guardianConsentAt),
      timezone: u.timezone,
      createdAt: u.createdAt.toISOString(),
      disabledAt: iso(u.disabledAt),
      deletionScheduledFor: iso(u.deletionScheduledFor),
      xpTotal: u.xpTotal,
      streakCurrent: u.streakCurrent,
      streakBest: u.streakBest,
      progressEpoch: u.progressEpoch,
      lastActivityDate: u.lastActivityDate,
    });
  });

  const logRoute = <R extends object>(
    path: string,
    fetch: (
      a: ReadActor,
      id: string,
      page: { limit: number; cursor?: string | undefined },
    ) => Promise<BoResult<{ items: R[]; nextCursor: string | null }> | null>,
    render: (page: { items: R[]; nextCursor: string | null }) => unknown,
  ) =>
    app.get(`/users/:id/${path}`, { onRequest }, async (req) => {
      const { id } = AdminUserIdParamsSchema.parse(req.params);
      const page = AdminPageQuerySchema.parse(req.query);
      const r = await guarded(() => fetch(actor(req), id, page));
      if (r === null) throw NOT_FOUND();
      if (!r.ok) refuse(r.code);
      return render(r);
    });

  logRoute(
    'auth-events',
    (a, id, p) => reads.authEvents(a, id, p),
    (p) =>
      AdminAuthEventsResponseSchema.parse({
        items: p.items.map((e) => ({ ...e, occurredAt: e.occurredAt.toISOString() })),
        nextCursor: p.nextCursor,
      }),
  );
  logRoute(
    'sync-batches',
    (a, id, p) => reads.syncBatches(a, id, p),
    (p) =>
      AdminSyncBatchesResponseSchema.parse({
        items: p.items.map((b) => ({ ...b, receivedAt: b.receivedAt.toISOString() })),
        nextCursor: p.nextCursor,
      }),
  );
  logRoute(
    'sessions',
    (a, id, p) => reads.userSessions(a, id, p),
    (p) =>
      AdminUserSessionsResponseSchema.parse({
        items: p.items.map((s) => ({
          ...s,
          createdAt: s.createdAt.toISOString(),
          lastSeenAt: s.lastSeenAt.toISOString(),
          expiresAt: s.expiresAt.toISOString(),
          absoluteExpiresAt: s.absoluteExpiresAt.toISOString(),
          revokedAt: iso(s.revokedAt),
        })),
        nextCursor: p.nextCursor,
      }),
  );
  logRoute(
    'progress-resets',
    (a, id, p) => reads.progressResets(a, id, p),
    (p) =>
      AdminProgressResetsResponseSchema.parse({
        items: p.items.map((r) => ({
          ...r,
          resetAt: r.resetAt.toISOString(),
          undoneAt: iso(r.undoneAt),
          purgedAt: iso(r.purgedAt),
        })),
        nextCursor: p.nextCursor,
      }),
  );

  /** Agregados sem dado pessoal (sem auditoria de leitura); janela limitada para nao varrer o historico inteiro. */
  app.get('/metrics/daily', { onRequest }, async (req) => {
    const q = AdminMetricsQuerySchema.parse(req.query);
    const to = q.to ?? utcDay(opts.now());
    const from = q.from ?? utcDay(Date.parse(`${to}T00:00:00Z`) - 29 * DAY_MS);
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
    if (Number.isNaN(span) || span < 0 || span + 1 > ADMIN_METRICS_MAX_DAYS) {
      throw new AppError(400, 'INVALID_RANGE', 'Intervalo de datas invalido.');
    }
    const days = await reads.metricsDaily(from, to);
    return AdminMetricsResponseSchema.parse({ from, to, days });
  });
}
