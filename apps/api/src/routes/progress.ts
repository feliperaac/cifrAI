import {
  CurriculumResponseSchema,
  ProgressQuerySchema,
  ProgressResponseSchema,
  ReviewDueQuerySchema,
  ReviewDueResponseSchema,
  SYNC_MAX_BODY_BYTES,
  SYNC_REJECT_CODES,
  SyncRequestSchema,
  SyncResponseSchema,
} from '@cifrai/shared';
import type { FastifyInstance } from 'fastify';
import { originOf } from '../activity/origin.js';
import type { ActivityLog } from '../activity/types.js';
import type { UserHook } from '../auth/guard.js';
import type { ContentCatalog } from '../content/catalog.js';
import type { ProgressService } from '../progress/service.js';

export interface ProgressLimits {
  /** `POST /v1/sync`: por IP (plugin) e por usuario (guarda), por minuto. */
  syncPerIpPerMin: number;
  syncPerUserPerMin: number;
  readPerIpPerMin: number;
}

export const DEFAULT_PROGRESS_LIMITS: ProgressLimits = {
  syncPerIpPerMin: 60,
  syncPerUserPerMin: 30,
  readPerIpPerMin: 120,
};

export interface ProgressRoutesOptions {
  progress: ProgressService;
  catalog: ContentCatalog;
  /** Registro de sync_batches (fail-open: erro ao gravar nao derruba o sync). */
  activity: ActivityLog;
  /** Guarda de sessao para POST (preParsing), ja com o limite por usuario do sync. */
  syncGuard: UserHook;
  /** Guarda de sessao para GET (preValidation), sem limite por usuario. */
  readGuard: UserHook;
  limits: ProgressLimits;
}

/** `If-None-Match` com um ou mais validadores (fracos ou fortes) ou `*`. */
function matchesEtag(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  return header
    .split(',')
    .map((v) => v.trim().replace(/^W\//, ''))
    .some((v) => v === '*' || v === etag);
}

const REJECT_CODES: ReadonlySet<string> = new Set(SYNC_REJECT_CODES);

const perMinute = (max: number) => ({ rateLimit: { max, timeWindow: 60_000 } });

/** Registrar DENTRO do escopo `/v1` do app.ts: la existem `req.credential` e a checagem de origem. */
export function progressRoutes(app: FastifyInstance, opts: ProgressRoutesOptions): void {
  const { progress, catalog, limits } = opts;

  app.post(
    '/v1/sync',
    {
      bodyLimit: SYNC_MAX_BODY_BYTES,
      config: perMinute(limits.syncPerIpPerMin),
      preParsing: [opts.syncGuard],
    },
    async (req) => {
      const body = SyncRequestSchema.parse(req.body);
      const startedAt = performance.now();
      const { response, stats } = await progress.sync(req.authUser, body);
      const rejectCodes = Object.fromEntries(
        Object.entries(stats.codes).filter(([code]) => REJECT_CODES.has(code)),
      );
      // Um registro por lote que chegou ao fim: so contagens e codigos de rejeicao, nunca payload nem ids de evento.
      await opts.activity.recordSyncBatch({
        userId: req.authUser.id,
        deviceId: body.deviceId.toLowerCase(),
        accepted: stats.accepted,
        duplicate: stats.duplicate,
        rejected: stats.rejected,
        rejectCodes,
        ...originOf(req),
      });
      // sync_batches nao tem colunas de duracao nem de epoca (V012): ficam so no log de aplicacao.
      req.log.info(
        {
          userId: req.authUser.id,
          ...stats,
          progressEpoch: response.state.progressEpoch,
          durationMs: Math.round(performance.now() - startedAt),
        },
        'sync',
      );
      return SyncResponseSchema.parse(response);
    },
  );

  app.get(
    '/v1/progress',
    { config: perMinute(limits.readPerIpPerMin), preValidation: [opts.readGuard] },
    async (req) => {
      const query = ProgressQuerySchema.parse(req.query);
      return ProgressResponseSchema.parse(await progress.getProgress(req.authUser, query));
    },
  );

  // Mesma credencial e mesmo teto por IP das leituras; `limit` 1..50 (padrao 20), ordem por DUE_AT.
  app.get(
    '/v1/review/due',
    { config: perMinute(limits.readPerIpPerMin), preValidation: [opts.readGuard] },
    async (req) => {
      const query = ReviewDueQuerySchema.parse(req.query);
      return ReviewDueResponseSchema.parse(await progress.reviewDue(req.authUser, query));
    },
  );

  // Conteudo publico (nao ha dado do aluno): cacheavel, validado por ETag = hash do curriculo serializado.
  app.get('/v1/curriculum', { config: perMinute(limits.readPerIpPerMin) }, async (req, reply) => {
    const etag = catalog.etag;
    void reply.header('etag', etag);
    void reply.header('cache-control', 'public, max-age=300');
    if (matchesEtag(req.headers['if-none-match'], etag)) return reply.status(304).send();
    return CurriculumResponseSchema.parse(catalog.curriculum);
  });
}
