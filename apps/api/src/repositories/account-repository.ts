import type {
  AccountStore,
  CancelDeletionResult,
  DeletionExecutionStore,
} from '../account/types.js';
import type { Database } from '../db/postgres.js';

export function createPostgresAccountStore(db: Database): AccountStore {
  return {
    scheduleDeletion: (userId, now, scheduledFor) =>
      db.withTransaction(async (conn) => {
        // `disabled_at = deletion_requested_at = now`: marca de que a desativacao e da exclusao (o cancelamento a desfaz so entao).
        const r = await conn.query<{ deletion_scheduled_for: Date }>(
          `UPDATE users
              SET disabled_at = COALESCE(disabled_at, $2::timestamptz),
                  deletion_requested_at = $2::timestamptz,
                  deletion_scheduled_for = $3::timestamptz,
                  deletion_source = 'self',
                  updated_at = $2::timestamptz
            WHERE id = $1::uuid AND deletion_scheduled_for IS NULL
        RETURNING deletion_scheduled_for`,
          [userId, now, scheduledFor],
        );
        const row = r.rows[0];
        if (row) {
          await conn.query(
            `UPDATE sessions SET revoked_at = $2::timestamptz WHERE user_id = $1::uuid AND revoked_at IS NULL`,
            [userId, now],
          );
          return { scheduledFor: row.deletion_scheduled_for, alreadyScheduled: false };
        }
        const existing = await conn.query<{ deletion_scheduled_for: Date | null }>(
          `SELECT deletion_scheduled_for FROM users WHERE id = $1::uuid`,
          [userId],
        );
        const found = existing.rows[0]?.deletion_scheduled_for;
        return found ? { scheduledFor: found, alreadyScheduled: true } : null;
      }),

    cancelDeletion: (userId, now) =>
      db.withTransaction(async (conn): Promise<CancelDeletionResult> => {
        const r = await conn.query(
          `UPDATE users
              SET disabled_at = CASE WHEN disabled_at = deletion_requested_at THEN NULL ELSE disabled_at END,
                  deletion_scheduled_for = NULL, deletion_requested_at = NULL, deletion_source = NULL,
                  updated_at = $2::timestamptz
            WHERE id = $1::uuid AND deletion_source = 'self' AND deletion_scheduled_for > $2::timestamptz`,
          [userId, now],
        );
        if (r.rowCount === 1) return 'cancelled';
        const s = await conn.query<{ deletion_scheduled_for: Date | null }>(
          `SELECT deletion_scheduled_for FROM users WHERE id = $1::uuid`,
          [userId],
        );
        return s.rows[0]?.deletion_scheduled_for ? 'not_cancellable' : 'not_pending';
      }),
  };
}

/** Conexao do papel `cifrai_backoffice`: le so a view sanitizada e executa a funcao DEFINER. */
export function createPostgresDeletionExecutionStore(db: Database): DeletionExecutionStore {
  return {
    listDue: (limit) =>
      db.withConnection(async (conn) => {
        const r = await conn.query<{ id: string }>(
          `SELECT v.id FROM cifrai.admin_v_users v
            WHERE v.deletion_scheduled_for IS NOT NULL AND v.deletion_scheduled_for <= now()
            ORDER BY v.deletion_scheduled_for LIMIT $1::integer`,
          [limit],
        );
        return r.rows.map((x) => x.id);
      }),

    execute: (userId, userHmac, keyVersion, requestId) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ r: { ok: boolean; code?: string } }>(
          `SELECT cifrai.bo_execute_deletion($1::uuid, $2::bytea, $3::smallint, $4) AS r`,
          [userId, userHmac, keyVersion, requestId],
        );
        const out = r.rows[0]?.r;
        return out?.ok
          ? { ok: true as const }
          : { ok: false as const, code: out?.code ?? 'UNKNOWN' };
      }),
  };
}
