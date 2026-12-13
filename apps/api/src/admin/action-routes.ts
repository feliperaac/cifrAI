import {
  AdminActionBodySchema,
  AdminIdempotencyKeySchema,
  AdminResetIdParamsSchema,
  AdminResetProgressResponseSchema,
  AdminRevokeResponseSchema,
  AdminScheduleDeletionBodySchema,
  AdminScheduleDeletionResponseSchema,
  AdminActionOkSchema,
  AdminUndoResetResponseSchema,
  AdminUserIdParamsSchema,
} from '@cifrai/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../errors.js';
import { IdempotencyCache } from './idempotency.js';
import { refusalError } from './refusal.js';
import type { AdminAuthService } from './service.js';
import type { BoResult, ReadActor } from './types.js';

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

const BODY_LIMIT = 4 * 1024;

export interface ActionRouteOptions {
  service: AdminAuthService;
  authenticate: Guard;
  requireStepUp: Guard;
  actor: (req: FastifyRequest) => ReadActor;
  ipLimit: { max: number; windowMs: number };
}

/**
 * Acoes administrativas destrutivas (F1-26.6d, ADR-0007). Cada rota, nesta ordem: portoes do plugin (host, Access, Origin,
 * JSON) -> sessao + CSRF -> step-up de ate 5 min -> limite por administrador -> `Idempotency-Key` -> Zod do corpo (motivo
 * 10 a 500 caracteres) -> funcao `bo_*` (reconfere sessao, papel owner, step-up e motivo; audita ok e denied na mesma
 * transacao). Viewer chega ao banco (que recusa FORBIDDEN e audita) desde que tenha feito step-up. So o SUCESSO fica
 * guardado na chave de idempotencia.
 */
export function registerActionRoutes(app: FastifyInstance, opts: ActionRouteOptions): void {
  const { service, actor } = opts;

  const limitPerAdmin = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const slot = service.actionLimiter.take(req.admin.adminId);
    if (!slot.allowed) {
      void reply.header('retry-after', String(slot.retryAfterSec));
      throw new AppError(429, 'RATE_LIMITED', 'Muitas acoes seguidas. Aguarde um pouco.');
    }
  };
  const onRequest = [opts.authenticate, opts.requireStepUp, limitPerAdmin] as never;
  const config = {
    rateLimit: { max: opts.ipLimit.max, timeWindow: opts.ipLimit.windowMs },
  };

  const route = <P, B extends { reason: string }, R extends object, O extends object>(
    path: string,
    bodySchema: { parse(v: unknown): B },
    run: (a: ReadActor, params: P, body: B) => Promise<BoResult<R>>,
    render: (r: R) => O,
    paramsSchema: { parse(v: unknown): P },
  ) =>
    app.post(path, { bodyLimit: BODY_LIMIT, onRequest, config }, async (req) => {
      const keyHeader = req.headers['idempotency-key'];
      const key = AdminIdempotencyKeySchema.safeParse(keyHeader);
      if (!key.success) {
        throw new AppError(
          400,
          'IDEMPOTENCY_KEY_REQUIRED',
          'Envie o cabecalho Idempotency-Key (8 a 64 caracteres: letras, digitos, _ e -).',
        );
      }
      const params = paramsSchema.parse(req.params);
      const body = bodySchema.parse(req.body ?? {});
      const hash = IdempotencyCache.hashRequest('POST', req.routeOptions.url ?? path, {
        params,
        body,
      });
      return service.idempotency.run(req.admin.adminId, key.data, hash, async () => {
        const r = await run(actor(req), params, body);
        if (!r.ok) throw refusalError(r.code);
        return { value: render(r), store: true };
      });
    });

  const userParams = AdminUserIdParamsSchema;

  route(
    '/users/:id/reset-progress',
    AdminActionBodySchema,
    (a, p: { id: string }, b) => service.actions.resetProgress(a, p.id, b.reason),
    (r) =>
      AdminResetProgressResponseSchema.parse({
        ok: true,
        resetId: r.resetId,
        eventCount: r.eventCount,
        xpBefore: r.xpBefore,
        progressEpoch: r.progressEpoch,
      }),
    userParams,
  );

  route(
    '/progress-resets/:resetId/undo',
    AdminActionBodySchema,
    (a, p: { resetId: string }, b) => service.actions.undoProgressReset(a, p.resetId, b.reason),
    (r) => AdminUndoResetResponseSchema.parse({ ok: true, ...r }),
    AdminResetIdParamsSchema,
  );

  route(
    '/users/:id/disable',
    AdminActionBodySchema,
    (a, p: { id: string }, b) => service.actions.disableUser(a, p.id, b.reason),
    (r) => AdminRevokeResponseSchema.parse({ ok: true, revoked: r.revoked }),
    userParams,
  );

  route(
    '/users/:id/enable',
    AdminActionBodySchema,
    (a, p: { id: string }, b) => service.actions.enableUser(a, p.id, b.reason),
    () => AdminActionOkSchema.parse({ ok: true }),
    userParams,
  );

  route(
    '/users/:id/revoke-sessions',
    AdminActionBodySchema,
    (a, p: { id: string }, b) => service.actions.revokeSessions(a, p.id, b.reason),
    (r) => AdminRevokeResponseSchema.parse({ ok: true, revoked: r.revoked }),
    userParams,
  );

  /** Mesmo caminho da exclusao do titular, com `source = 'admin'`: 7 dias de janela ou `immediate` (o agendador executa). */
  route(
    '/users/:id/deletion',
    AdminScheduleDeletionBodySchema,
    (a, p: { id: string }, b) => service.actions.scheduleDeletion(a, p.id, b.reason, b.immediate),
    (r) =>
      AdminScheduleDeletionResponseSchema.parse({
        ok: true,
        scheduledFor: r.scheduledFor.toISOString(),
        revoked: r.revoked,
      }),
    userParams,
  );

  route(
    '/users/:id/deletion/cancel',
    AdminActionBodySchema,
    (a, p: { id: string }, b) => service.actions.cancelDeletion(a, p.id, b.reason),
    () => AdminActionOkSchema.parse({ ok: true }),
    userParams,
  );
}
