import { decodeCursor, encodeCursor } from '../admin/cursor.js';
import {
  type AdminReadStore,
  type AuditRow,
  type AuthEventRow,
  type BoResult,
  type CursorPage,
  InvalidRangeError,
  type MetricsDayRow,
  type ProgressResetRow,
  type ReadActor,
  type SyncBatchRow,
  type UserDetailRow,
  type UserListRow,
  type UserLogScope,
  type UserSessionRow,
  type UserStatus,
} from '../admin/types.js';
import type { Database, PoolClient } from '../db/postgres.js';

/**
 * A lista NAO seleciona `last_activity_date`: a view e security_barrier e o subselect correlato rodaria para TODA linha antes
 * do ORDER BY/LIMIT (200 ms com 50 mil usuarios, medido); sem a coluna o plano o descarta (10 ms). So o detalhe a le.
 */
interface AuditJson {
  ok: boolean;
  code?: string;
  next_cursor?: number | null;
  items?: {
    chain_seq: number;
    occurred_at: string;
    admin_id: string | null;
    admin_email: string | null;
    action: string;
    target_user_id: string | null;
    result: 'ok' | 'denied' | 'error';
    reason: string | null;
    request_id: string | null;
    code: string | null;
    scope: string | null;
  }[];
}

/** `to_char` com 6 casas, em UTC: valor do cursor sem perda de precisao. */
const CURSOR_TS = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Escapa `\`, `%` e `_`: a busca e "contem" literal; o usuario nao injeta curinga. */
export const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);

const statusOf = (disabledAt: Date | null, scheduled: Date | null): UserStatus =>
  scheduled ? 'pending_deletion' : disabledAt ? 'disabled' : 'active';

function paginate<T extends { cursorT: string; cursorI: string }, O>(
  rows: T[],
  limit: number,
  map: (r: T) => O,
): CursorPage<O> {
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(map),
    nextCursor:
      rows.length > limit && last ? encodeCursor({ t: last.cursorT, i: last.cursorI }) : null,
  };
}

type Conn = PoolClient;

/**
 * Leituras do back-office. Conexao do papel `cifrai_backoffice`: so as views `admin_v_*` (nenhuma tabela base). As que
 * entregam dado pessoal gravam `bo_record_read` antes de devolver, na mesma transacao.
 */
export function createAdminReads(db: Database): AdminReadStore {
  /** existe? -> auditoria (`admin.read`) -> leitura. Inexistente = null (sem auditoria); sessao invalida = `{ok:false}`. */
  async function audited<T>(
    a: ReadActor,
    userId: string,
    scope: UserLogScope | 'user_detail',
    read: (conn: Conn) => Promise<T>,
  ): Promise<BoResult<{ data: T }> | null> {
    return db.withTransaction(async (conn) => {
      const exists = await conn.query<{ id: string }>(
        `SELECT id FROM cifrai.admin_v_users WHERE id = $1::uuid`,
        [userId],
      );
      if (!exists.rows[0]) return null;
      const r = await conn.query<{ r: { ok: boolean; code?: string } }>(
        `SELECT cifrai.bo_record_read($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::inet, $7::text) AS r`,
        [a.adminId, a.sessionId, userId, scope, a.ctx.requestId, a.ctx.ip, a.ctx.userAgent],
      );
      const j = r.rows[0]?.r;
      if (!j?.ok) return { ok: false as const, code: j?.code ?? 'UNKNOWN' };
      return { ok: true as const, data: await read(conn) };
    });
  }

  return {
    listUsers: (f) =>
      db.withConnection(async (conn) => {
        const cur = f.cursor ? decodeCursor(f.cursor, 'uuid') : null;
        const q = f.q && f.q.length > 0 ? f.q : null;
        const r = await conn.query<{
          id: string;
          email: string;
          has_password: boolean;
          has_google: boolean;
          created_at: Date;
          disabled_at: Date | null;
          deletion_scheduled_for: Date | null;
          xp_total: number;
          streak_current: number;
          cursor_t: string;
        }>(
          `SELECT id, email, has_password, has_google, created_at, disabled_at, deletion_scheduled_for,
                  xp_total, streak_current,
                  to_char(created_at AT TIME ZONE 'UTC', ${CURSOR_TS}) AS cursor_t
             FROM cifrai.admin_v_users
            WHERE ($1::text IS NULL OR email ILIKE $1::text ESCAPE '\\' OR display_name ILIKE $1::text ESCAPE '\\'
                   OR id = $2::uuid)
              AND ($3::text IS NULL
                   OR ($3::text = 'pending_deletion' AND deletion_scheduled_for IS NOT NULL)
                   OR ($3::text = 'disabled' AND deletion_scheduled_for IS NULL AND disabled_at IS NOT NULL)
                   OR ($3::text = 'active' AND deletion_scheduled_for IS NULL AND disabled_at IS NULL))
              AND ($4::text IS NULL OR ($4::text = 'password' AND has_password) OR ($4::text = 'google' AND has_google))
              AND ($5::date IS NULL OR created_at >= (($5::date)::timestamp AT TIME ZONE 'UTC'))
              AND ($6::date IS NULL OR created_at < (($6::date + 1)::timestamp AT TIME ZONE 'UTC'))
              AND ($7::text IS NULL OR (created_at, id) < ($7::timestamptz, $8::uuid))
            ORDER BY created_at DESC, id DESC
            LIMIT $9::int`,
          [
            q === null ? null : `%${likeEscape(q)}%`,
            q !== null && UUID_RE.test(q) ? q : null,
            f.status ?? null,
            f.provider ?? null,
            f.createdFrom ?? null,
            f.createdTo ?? null,
            cur?.t ?? null,
            cur?.i ?? null,
            f.limit + 1,
          ],
        );
        return paginate(
          r.rows.map((x) => ({ ...x, cursorT: x.cursor_t, cursorI: x.id })),
          f.limit,
          (x): UserListRow => ({
            id: x.id,
            email: x.email,
            status: statusOf(x.disabled_at, x.deletion_scheduled_for),
            hasPassword: x.has_password,
            hasGoogle: x.has_google,
            createdAt: x.created_at,
            xpTotal: x.xp_total,
            streakCurrent: x.streak_current,
          }),
        );
      }),

    async userDetail(a, userId) {
      const r = await audited(a, userId, 'user_detail', async (conn) => {
        const q = await conn.query<{
          id: string;
          email: string;
          display_name: string | null;
          has_password: boolean;
          has_google: boolean;
          age_band: '<18' | '18+' | null;
          guardian_consent_at: Date | null;
          timezone: string;
          created_at: Date;
          disabled_at: Date | null;
          deletion_scheduled_for: Date | null;
          xp_total: number;
          streak_current: number;
          streak_best: number;
          progress_epoch: number;
          last_activity_date: string | null;
        }>(
          `SELECT id, email, display_name, has_password, has_google, age_band, guardian_consent_at, timezone,
                  created_at, disabled_at, deletion_scheduled_for, xp_total, streak_current, streak_best,
                  progress_epoch, last_activity_date
             FROM cifrai.admin_v_users WHERE id = $1::uuid`,
          [userId],
        );
        const x = q.rows[0];
        if (!x) return null;
        const user: UserDetailRow = {
          id: x.id,
          email: x.email,
          displayName: x.display_name,
          status: statusOf(x.disabled_at, x.deletion_scheduled_for),
          hasPassword: x.has_password,
          hasGoogle: x.has_google,
          ageBand: x.age_band,
          guardianConsentAt: x.guardian_consent_at,
          timezone: x.timezone,
          createdAt: x.created_at,
          disabledAt: x.disabled_at,
          deletionScheduledFor: x.deletion_scheduled_for,
          xpTotal: x.xp_total,
          streakCurrent: x.streak_current,
          streakBest: x.streak_best,
          progressEpoch: x.progress_epoch,
          lastActivityDate: x.last_activity_date,
        };
        return user;
      });
      if (r === null) return null;
      if (!r.ok) return r;
      return r.data ? { ok: true as const, user: r.data } : null;
    },

    async authEvents(a, userId, page) {
      const cur = page.cursor ? decodeCursor(page.cursor, 'bigint') : null;
      const r = await audited(a, userId, 'auth_events', async (conn) => {
        const q = await conn.query<{
          id: number;
          event_type: string;
          reason: string | null;
          occurred_at: Date;
          ip: string | null;
          user_agent: string | null;
          client_kind: string | null;
          cursor_t: string;
        }>(
          `SELECT id, event_type, reason, occurred_at, host(ip) AS ip, user_agent, client_kind,
                  to_char(occurred_at AT TIME ZONE 'UTC', ${CURSOR_TS}) AS cursor_t
             FROM cifrai.admin_v_auth_events
            WHERE user_id = $1::uuid
              AND ($2::text IS NULL OR (occurred_at, id) < ($2::timestamptz, $3::bigint))
            ORDER BY occurred_at DESC, id DESC
            LIMIT $4::int`,
          [userId, cur?.t ?? null, cur?.i ?? null, page.limit + 1],
        );
        return paginate(
          q.rows.map((x) => ({ ...x, cursorT: x.cursor_t, cursorI: String(x.id) })),
          page.limit,
          (x): AuthEventRow => ({
            id: x.id,
            eventType: x.event_type,
            reason: x.reason,
            occurredAt: x.occurred_at,
            ip: x.ip,
            userAgent: x.user_agent,
            clientKind: x.client_kind,
          }),
        );
      });
      return flatten(r);
    },

    async syncBatches(a, userId, page) {
      const cur = page.cursor ? decodeCursor(page.cursor, 'bigint') : null;
      const r = await audited(a, userId, 'sync_batches', async (conn) => {
        const q = await conn.query<{
          id: number;
          device_id: string;
          accepted: number;
          duplicate: number;
          rejected: number;
          reject_codes: string;
          received_at: Date;
          ip: string | null;
          user_agent: string | null;
          duration_ms: number | null;
          progress_epoch: number | null;
          cursor_t: string;
        }>(
          `SELECT id, device_id, accepted, duplicate, rejected, reject_codes, received_at, host(ip) AS ip, user_agent,
                  duration_ms, progress_epoch,
                  to_char(received_at AT TIME ZONE 'UTC', ${CURSOR_TS}) AS cursor_t
             FROM cifrai.admin_v_sync_batches
            WHERE user_id = $1::uuid
              AND ($2::text IS NULL OR (received_at, id) < ($2::timestamptz, $3::bigint))
            ORDER BY received_at DESC, id DESC
            LIMIT $4::int`,
          [userId, cur?.t ?? null, cur?.i ?? null, page.limit + 1],
        );
        return paginate(
          q.rows.map((x) => ({ ...x, cursorT: x.cursor_t, cursorI: String(x.id) })),
          page.limit,
          (x): SyncBatchRow => ({
            id: x.id,
            deviceId: x.device_id,
            accepted: x.accepted,
            duplicate: x.duplicate,
            rejected: x.rejected,
            rejectCodes: parseObject(x.reject_codes),
            receivedAt: x.received_at,
            ip: x.ip,
            userAgent: x.user_agent,
            durationMs: x.duration_ms,
            progressEpoch: x.progress_epoch,
          }),
        );
      });
      return flatten(r);
    },

    async userSessions(a, userId, page) {
      const cur = page.cursor ? decodeCursor(page.cursor, 'uuid') : null;
      const r = await audited(a, userId, 'sessions', async (conn) => {
        const q = await conn.query<{
          id: string;
          client_kind: string | null;
          created_at: Date;
          last_seen_at: Date;
          expires_at: Date;
          absolute_expires_at: Date;
          revoked_at: Date | null;
          cursor_t: string;
        }>(
          `SELECT id, client_kind, created_at, last_seen_at, expires_at, absolute_expires_at, revoked_at,
                  to_char(created_at AT TIME ZONE 'UTC', ${CURSOR_TS}) AS cursor_t
             FROM cifrai.admin_v_user_sessions
            WHERE user_id = $1::uuid
              AND ($2::text IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
            ORDER BY created_at DESC, id DESC
            LIMIT $4::int`,
          [userId, cur?.t ?? null, cur?.i ?? null, page.limit + 1],
        );
        return paginate(
          q.rows.map((x) => ({ ...x, cursorT: x.cursor_t, cursorI: x.id })),
          page.limit,
          (x): UserSessionRow => ({
            id: x.id,
            clientKind: x.client_kind,
            createdAt: x.created_at,
            lastSeenAt: x.last_seen_at,
            expiresAt: x.expires_at,
            absoluteExpiresAt: x.absolute_expires_at,
            revokedAt: x.revoked_at,
          }),
        );
      });
      return flatten(r);
    },

    async progressResets(a, userId, page) {
      const cur = page.cursor ? decodeCursor(page.cursor, 'bigint') : null;
      const r = await audited(a, userId, 'progress_resets', async (conn) => {
        const q = await conn.query<{
          id: number;
          source: string;
          reset_at: Date;
          event_count: number;
          xp_before: number;
          undone_at: Date | null;
          purged_at: Date | null;
          cursor_t: string;
        }>(
          `SELECT id, source, reset_at, event_count, xp_before, undone_at, purged_at,
                  to_char(reset_at AT TIME ZONE 'UTC', ${CURSOR_TS}) AS cursor_t
             FROM cifrai.admin_v_progress_resets
            WHERE user_id = $1::uuid
              AND ($2::text IS NULL OR (reset_at, id) < ($2::timestamptz, $3::bigint))
            ORDER BY reset_at DESC, id DESC
            LIMIT $4::int`,
          [userId, cur?.t ?? null, cur?.i ?? null, page.limit + 1],
        );
        return paginate(
          q.rows.map((x) => ({ ...x, cursorT: x.cursor_t, cursorI: String(x.id) })),
          page.limit,
          (x): ProgressResetRow => ({
            id: x.id,
            source: x.source,
            resetAt: x.reset_at,
            eventCount: x.event_count,
            xpBefore: x.xp_before,
            undoneAt: x.undone_at,
            purgedAt: x.purged_at,
          }),
        );
      });
      return flatten(r);
    },

    async auditList(a, f) {
      return db.withTransaction(async (conn) => {
        const r = await conn.query<{ r: AuditJson }>(
          `SELECT cifrai.bo_audit_list($1::uuid, $2::uuid, $3::integer, $4::bigint, $5::text, $6::text, $7::uuid, $8::text, $9::inet, $10::text) AS r`,
          [
            a.adminId,
            a.sessionId,
            f.limit,
            f.beforeSeq ?? null,
            f.action ?? null,
            f.result ?? null,
            f.target ?? null,
            a.ctx.requestId,
            a.ctx.ip,
            a.ctx.userAgent,
          ],
        );
        const j = r.rows[0]?.r;
        if (!j?.ok) return { ok: false as const, code: j?.code ?? 'UNKNOWN' };
        const items = (j.items ?? []).map((x): AuditRow => ({
          chainSeq: x.chain_seq,
          occurredAt: x.occurred_at,
          adminId: x.admin_id,
          adminEmail: x.admin_email,
          action: x.action,
          targetUserId: x.target_user_id,
          result: x.result,
          reason: x.reason,
          requestId: x.request_id,
          code: x.code,
          scope: x.scope,
        }));
        const next = j.next_cursor;
        if (next !== null && next !== undefined && !Number.isSafeInteger(next)) {
          throw new Error('bo_audit_list: cursor fora do inteiro seguro');
        }
        return { ok: true as const, items, nextSeq: next ?? null };
      });
    },

    async metricsDaily(from, to) {
      try {
        return await db.withConnection(async (conn) => {
          const r = await conn.query<{
            day: string;
            signups: number;
            active_users: number;
            xp: number;
            lessons_completed: number;
          }>(
            `SELECT day, signups, active_users, xp, lessons_completed FROM cifrai.bo_metrics_daily($1::date, $2::date)`,
            [from, to],
          );
          return r.rows.map((x): MetricsDayRow => ({
            day: x.day,
            signups: x.signups,
            activeUsers: x.active_users,
            xp: x.xp,
            lessonsCompleted: x.lessons_completed,
          }));
        });
      } catch (err) {
        if ((err as { code?: unknown } | null)?.code === 'CA401') throw new InvalidRangeError();
        throw err;
      }
    },
  };

  function flatten<T>(r: BoResult<{ data: T }> | null): BoResult<T> | null {
    if (r === null) return null;
    if (!r.ok) return r;
    return { ok: true, ...(r.data as object) } as never;
  }
}

function parseObject(s: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
