import type { Database } from '../db/postgres.js';
import type { LogPurger } from '../scheduler/jobs.js';
import type { JobLock } from '../scheduler/scheduler.js';

/** Chaves do lock advisory (bigint) por tarefa; faixa 7007xxx e a do projeto (a auditoria usa 7007001). */
const LOCK_KEYS: Record<string, number> = { deletions: 7007010, purge_logs: 7007011 };

/**
 * Lock de transacao: `pg_try_advisory_xact_lock` numa transacao que fica aberta enquanto a tarefa roda e se solta sozinho no
 * COMMIT/ROLLBACK (ou se a conexao cair), sem lock de sessao pendurado no pool.
 */
export function createPostgresJobLock(db: Database): JobLock {
  return (jobName, fn) => {
    const key = LOCK_KEYS[jobName];
    if (key === undefined) throw new Error('tarefa sem chave de lock');
    return db.withTransaction(async (conn) => {
      const r = await conn.query<{ ok: boolean }>(
        `SELECT pg_try_advisory_xact_lock($1::bigint) AS ok`,
        [key],
      );
      if (r.rows[0]?.ok !== true) return false;
      await fn();
      return true;
    });
  };
}

export function createPostgresLogPurger(db: Database): LogPurger {
  return {
    purgeExpiredLogs: (requestId) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ r: Record<string, unknown> }>(
          `SELECT cifrai.bo_purge_expired_logs($1) AS r`,
          [requestId],
        );
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(r.rows[0]?.r ?? {}))
          if (typeof v === 'number') out[k] = v;
        return out;
      }),
  };
}
