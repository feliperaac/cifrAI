import type { AdminActionStore, BoResult, ReadActor } from '../admin/types.js';
import type { Database } from '../db/postgres.js';

interface ActionJson {
  ok?: boolean;
  code?: string;
  revoked?: number;
  reset_id?: number;
  event_count?: number;
  xp_before?: number;
  progress_epoch?: number;
  restored_events?: number;
  orphan_events?: number;
  rebuild_pending?: boolean;
  scheduled_for?: string;
}

const NUM = (v: number | undefined): number => (Number.isSafeInteger(v) ? (v as number) : 0);

/**
 * Acoes destrutivas do back-office: uma funcao `bo_*` (V016) por chamada, na transacao do chamador. Recusa esperada
 * (`{ok:false, code}`) devolve normalmente e a transacao sofre COMMIT (a linha `denied` da auditoria persiste); excecao = ROLLBACK.
 * O banco confere sessao, papel owner, step-up e motivo; aqui so se traduz o JSON. Sem SQL dinamico.
 */
export function createAdminActions(db: Database): AdminActionStore {
  const call = <T extends object>(
    sql: string,
    params: unknown[],
    map: (j: ActionJson) => T,
  ): Promise<BoResult<T>> =>
    db.withTransaction(async (conn) => {
      const r = await conn.query<{ r: ActionJson }>(sql, params);
      const j = r.rows[0]?.r;
      if (!j?.ok) return { ok: false as const, code: j?.code ?? 'UNKNOWN' };
      return { ok: true as const, ...map(j) };
    });
  const ctxParams = (a: ReadActor) => [a.ctx.requestId, a.ctx.ip, a.ctx.userAgent];

  return {
    resetProgress: (a, userId, reason) =>
      call(
        `SELECT cifrai.bo_reset_progress($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::inet, $7::text) AS r`,
        [a.adminId, a.sessionId, userId, reason, ...ctxParams(a)],
        (j) => ({
          resetId: NUM(j.reset_id),
          eventCount: NUM(j.event_count),
          xpBefore: NUM(j.xp_before),
          progressEpoch: NUM(j.progress_epoch),
        }),
      ),

    undoProgressReset: (a, resetId, reason) =>
      call(
        `SELECT cifrai.bo_undo_progress_reset($1::uuid, $2::uuid, $3::bigint, $4::text, $5::text, $6::inet, $7::text) AS r`,
        [a.adminId, a.sessionId, resetId, reason, ...ctxParams(a)],
        (j) => ({
          resetId: NUM(j.reset_id),
          restoredEvents: NUM(j.restored_events),
          orphanEvents: NUM(j.orphan_events),
          progressEpoch: NUM(j.progress_epoch),
          rebuildPending: j.rebuild_pending === true,
        }),
      ),

    disableUser: (a, userId, reason) =>
      call(
        `SELECT cifrai.bo_disable_user($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::inet, $7::text) AS r`,
        [a.adminId, a.sessionId, userId, reason, ...ctxParams(a)],
        (j) => ({ revoked: NUM(j.revoked) }),
      ),

    enableUser: (a, userId, reason) =>
      call(
        `SELECT cifrai.bo_enable_user($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::inet, $7::text) AS r`,
        [a.adminId, a.sessionId, userId, reason, ...ctxParams(a)],
        () => ({}),
      ),

    revokeSessions: (a, userId, reason) =>
      call(
        `SELECT cifrai.bo_revoke_sessions($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::inet, $7::text) AS r`,
        [a.adminId, a.sessionId, userId, reason, ...ctxParams(a)],
        (j) => ({ revoked: NUM(j.revoked) }),
      ),

    scheduleDeletion: (a, userId, reason, immediate) =>
      call(
        `SELECT cifrai.bo_schedule_deletion($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::inet, $7::text, $8::boolean) AS r`,
        [a.adminId, a.sessionId, userId, reason, ...ctxParams(a), immediate],
        (j) => ({ scheduledFor: new Date(j.scheduled_for ?? 0), revoked: NUM(j.revoked) }),
      ),

    cancelDeletion: (a, userId, reason) =>
      call(
        `SELECT cifrai.bo_cancel_deletion($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::inet, $7::text) AS r`,
        [a.adminId, a.sessionId, userId, reason, ...ctxParams(a)],
        () => ({}),
      ),
  };
}
