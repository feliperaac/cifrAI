import { EXPORT_MAX_EVENTS } from '@cifrai/shared';
import type {
  AccountStore,
  CancelDeletionResult,
  DeletionExecutionStore,
} from '../account/types.js';
import type { Database } from '../db/postgres.js';
import { USER_COLUMNS, toUser, type UserRow } from './auth-repository.js';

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

    updateProfile: async (userId, patch, now) => {
      // COALESCE nao serve para limpar o nome: o flag `$2` diz se o campo veio no PATCH (null = limpar).
      const r = await db.withConnection((conn) =>
        conn.query<UserRow>(
          `UPDATE users u
              SET display_name = CASE WHEN $2::boolean THEN $3::varchar ELSE display_name END,
                  timezone = COALESCE($4::varchar, timezone),
                  locale = COALESCE($5::varchar, locale),
                  left_handed = COALESCE($6::boolean, left_handed),
                  updated_at = $7::timestamptz
            WHERE id = $1::uuid AND deletion_scheduled_for IS NULL
        RETURNING ${USER_COLUMNS}`,
          [
            userId,
            patch.displayName !== undefined,
            patch.displayName ?? null,
            patch.timezone ?? null,
            patch.locale ?? null,
            patch.leftHanded ?? null,
            now,
          ],
        ),
      );
      return r.rows[0] ? toUser(r.rows[0]) : null;
    },

    exportData: (userId) =>
      db.withTransaction(async (conn) => {
        // Snapshot consistente entre as consultas; todas filtram por user_id (so dados do titular).
        await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
        const state = await conn.query<{
          xp_total: number;
          streak_current: number;
          streak_best: number;
          streak_last_date: string | null;
          daily_goal_xp: number;
          updated_at: Date;
        }>(
          `SELECT xp_total, streak_current, streak_best, streak_last_date, daily_goal_xp, updated_at
             FROM user_progress_state WHERE user_id = $1::uuid`,
          [userId],
        );
        const lessons = await conn.query<{
          lesson_id: string;
          completions: number;
          best_score: number | null;
          first_completed_at: Date | null;
          last_completed_at: Date | null;
        }>(
          `SELECT lesson_id, completions, best_score, first_completed_at, last_completed_at
             FROM lesson_progress WHERE user_id = $1::uuid ORDER BY lesson_id`,
          [userId],
        );
        const cards = await conn.query<{
          card_id: string;
          easiness: string;
          interval_days: number;
          repetitions: number;
          due_at: Date;
          last_reviewed_at: Date | null;
        }>(
          `SELECT card_id, easiness, interval_days, repetitions, due_at, last_reviewed_at
             FROM review_cards WHERE user_id = $1::uuid ORDER BY card_id`,
          [userId],
        );
        const days = await conn.query<{
          local_date: string;
          xp: number;
          lessons_completed: number;
          goal_xp: number;
          goal_met: boolean;
        }>(
          `SELECT local_date, xp, lessons_completed, goal_xp, goal_met
             FROM daily_activity WHERE user_id = $1::uuid ORDER BY local_date`,
          [userId],
        );
        const devices = await conn.query<{
          device_id: string;
          first_seen_at: Date;
          last_sync_at: Date;
        }>(
          `SELECT device_id, first_seen_at, last_sync_at
             FROM sync_devices WHERE user_id = $1::uuid ORDER BY first_seen_at`,
          [userId],
        );
        const events = await conn.query<{
          id: string;
          device_id: string;
          event_type: string;
          subject_key: string | null;
          payload: string;
          effective_ts: Date;
          local_date: string;
          received_at: Date;
        }>(
          `SELECT id, device_id, event_type, subject_key, payload, effective_ts, local_date, received_at
             FROM progress_events WHERE user_id = $1::uuid ORDER BY server_seq LIMIT $2::integer`,
          [userId, EXPORT_MAX_EVENTS + 1],
        );
        const sessions = await conn.query<{
          client_kind: 'web' | 'native';
          created_at: Date;
          last_seen_at: Date;
          expires_at: Date;
          revoked_at: Date | null;
        }>(
          `SELECT client_kind, created_at, last_seen_at, expires_at, revoked_at
             FROM sessions WHERE user_id = $1::uuid ORDER BY created_at`,
          [userId],
        );
        // Funcoes SECURITY DEFINER (V025): unico caminho de leitura de user_auth_events/sync_batches; IP ja truncado.
        const authEvents = await conn.query<{
          event_type: string;
          reason: string | null;
          occurred_at: Date;
          ip_truncated: string | null;
          user_agent_summary: string | null;
          client_kind: 'web' | 'native' | null;
        }>(
          `SELECT event_type, reason, occurred_at, ip_truncated, user_agent_summary, client_kind
             FROM cifrai.app_account_auth_activity($1::uuid)`,
          [userId],
        );
        const syncBatches = await conn.query<{
          received_at: Date;
          accepted: number;
          duplicate: number;
          rejected: number;
          ip_truncated: string | null;
          user_agent_summary: string | null;
        }>(
          `SELECT received_at, accepted, duplicate, rejected, ip_truncated, user_agent_summary
             FROM cifrai.app_account_sync_activity($1::uuid)`,
          [userId],
        );
        const st = state.rows[0];
        return {
          progress: {
            state: st
              ? {
                  xpTotal: st.xp_total,
                  streakCurrent: st.streak_current,
                  streakBest: st.streak_best,
                  streakLastDate: st.streak_last_date,
                  dailyGoalXp: st.daily_goal_xp,
                  updatedAt: st.updated_at.toISOString(),
                }
              : null,
            lessons: lessons.rows.map((r) => ({
              lessonId: r.lesson_id,
              completions: r.completions,
              bestScore: r.best_score,
              firstCompletedAt: iso(r.first_completed_at),
              lastCompletedAt: iso(r.last_completed_at),
            })),
            reviewCards: cards.rows.map((r) => ({
              cardId: r.card_id,
              easiness: Number(r.easiness),
              intervalDays: r.interval_days,
              repetitions: r.repetitions,
              dueAt: r.due_at.toISOString(),
              lastReviewedAt: iso(r.last_reviewed_at),
            })),
            dailyActivity: days.rows.map((r) => ({
              localDate: r.local_date,
              xp: r.xp,
              lessonsCompleted: r.lessons_completed,
              goalXp: r.goal_xp,
              goalMet: r.goal_met,
            })),
            devices: devices.rows.map((r) => ({
              deviceId: r.device_id,
              firstSeenAt: r.first_seen_at.toISOString(),
              lastSyncAt: r.last_sync_at.toISOString(),
            })),
            events: events.rows.slice(0, EXPORT_MAX_EVENTS).map((r) => ({
              id: r.id,
              deviceId: r.device_id,
              type: r.event_type,
              subjectKey: r.subject_key,
              payload: JSON.parse(r.payload) as Record<string, unknown>,
              effectiveAt: r.effective_ts.toISOString(),
              localDate: r.local_date,
              receivedAt: r.received_at.toISOString(),
            })),
            eventsTruncated: events.rows.length > EXPORT_MAX_EVENTS,
          },
          sessions: sessions.rows.map((r) => ({
            clientKind: r.client_kind,
            createdAt: r.created_at.toISOString(),
            lastSeenAt: r.last_seen_at.toISOString(),
            expiresAt: r.expires_at.toISOString(),
            revokedAt: iso(r.revoked_at),
          })),
          authEvents: authEvents.rows.map((r) => ({
            eventType: r.event_type,
            reason: r.reason,
            occurredAt: r.occurred_at.toISOString(),
            ipTruncated: r.ip_truncated,
            userAgentSummary: r.user_agent_summary,
            clientKind: r.client_kind,
          })),
          syncBatches: syncBatches.rows.map((r) => ({
            receivedAt: r.received_at.toISOString(),
            accepted: r.accepted,
            duplicate: r.duplicate,
            rejected: r.rejected,
            ipTruncated: r.ip_truncated,
            userAgentSummary: r.user_agent_summary,
          })),
        };
      }),
  };
}

/**
 * Conexao do papel `cifrai_scheduler` (V022): so EXECUTE em `bo_list_due_deletions`/`bo_execute_deletion`/`bo_purge_expired_logs`,
 * sem SELECT em tabela nem view. A chave do HMAC vai como parametro ligado (nunca logar parametros).
 */
export function createPostgresDeletionExecutionStore(db: Database): DeletionExecutionStore {
  return {
    listDue: (limit) =>
      db.withConnection(async (conn) => {
        const r = await conn.query<{ ids: string[] | null }>(
          `SELECT cifrai.bo_list_due_deletions($1::integer)::text[] AS ids`,
          [limit],
        );
        return r.rows[0]?.ids ?? [];
      }),

    execute: (userId, keyVersion, hmacKey, requestId) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ r: { ok: boolean; code?: string } }>(
          `SELECT cifrai.bo_execute_deletion($1::uuid, $2::smallint, $3::bytea, $4) AS r`,
          [userId, keyVersion, hmacKey, requestId],
        );
        const out = r.rows[0]?.r;
        return out?.ok
          ? { ok: true as const }
          : { ok: false as const, code: out?.code ?? 'UNKNOWN' };
      }),
  };
}
