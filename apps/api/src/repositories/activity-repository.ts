import type { ActivityLog } from '../activity/types.js';
import type { Database } from '../db/postgres.js';

/**
 * `cifrai_app` so tem INSERT nestas tabelas (V012): nada de `RETURNING` nem leitura. Identity GENERATED ALWAYS
 * dispensa privilegio na sequence.
 */
export function createPostgresActivityLog(db: Database): ActivityLog {
  return {
    recordAuthEvent: (e) =>
      db.withConnection(async (conn) => {
        await conn.query(
          `INSERT INTO user_auth_events (user_id, event_type, reason, ip, user_agent, client_kind)
           VALUES ($1::uuid, $2, $3, $4::inet, $5, $6)`,
          [e.userId, e.type, e.reason ?? null, e.ip, e.userAgent, e.clientKind],
        );
      }),

    recordSyncBatch: (b) =>
      db.withConnection(async (conn) => {
        await conn.query(
          `INSERT INTO sync_batches (user_id, device_id, accepted, duplicate, rejected, reject_codes, ip, user_agent,
                                  duration_ms, progress_epoch)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::inet, $8, $9::integer, $10::integer)`,
          [
            b.userId,
            b.deviceId,
            b.accepted,
            b.duplicate,
            b.rejected,
            JSON.stringify(b.rejectCodes),
            b.ip,
            b.userAgent,
            b.durationMs ?? null,
            b.progressEpoch ?? null,
          ],
        );
      }),
  };
}
