import type { AuthStore, NewSession, NewUser, SessionRecord, UserRecord } from '../auth/types.js';
import { isUniqueViolation } from '../db/errors.js';
import type { Database, PoolClient } from '../db/postgres.js';
import { AppError } from '../errors.js';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string | null;
  google_sub: string | null;
  display_name: string | null;
  birth_date: string | null;
  guardian_consent_at: Date | null;
  timezone: string;
  locale: string;
  left_handed: boolean;
  created_at: Date;
  disabled_at: Date | null;
  deletion_scheduled_for: Date | null;
}

export const USER_COLUMNS = `u.id, u.email, u.password_hash, u.google_sub, u.display_name, u.birth_date,
       u.guardian_consent_at, u.timezone, u.locale, u.left_handed, u.created_at, u.disabled_at,
       u.deletion_scheduled_for`;

export const toUser = (r: UserRow): UserRecord => ({
  id: r.id,
  email: r.email,
  passwordHash: r.password_hash,
  googleSub: r.google_sub,
  displayName: r.display_name,
  birthDate: r.birth_date,
  guardianConsentAt: r.guardian_consent_at,
  timezone: r.timezone,
  locale: r.locale,
  leftHanded: r.left_handed,
  createdAt: r.created_at,
  disabledAt: r.disabled_at,
  deletionScheduledFor: r.deletion_scheduled_for,
});

async function insertSession(conn: PoolClient, s: NewSession): Promise<void> {
  await conn.query(
    `INSERT INTO sessions (id, user_id, token_hash, client_kind, created_at, last_seen_at, expires_at, absolute_expires_at)
     VALUES ($1, $2, $3, $4, $5, $5, $6, $7)`,
    [s.id, s.userId, s.tokenHash, s.clientKind, s.createdAt, s.expiresAt, s.absoluteExpiresAt],
  );
}

export function createPostgresAuthStore(db: Database): AuthStore {
  return {
    async createUserWithSession(user: NewUser, session: NewSession, dailyGoalXp) {
      try {
        await db.withTransaction(async (conn) => {
          await conn.query(
            `INSERT INTO users (id, email, password_hash, google_sub, display_name, birth_date, guardian_consent_at, timezone, locale)
             VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9)`,
            [
              user.id,
              user.email,
              user.passwordHash,
              user.googleSub ?? null,
              // '' nao vira NULL no Postgres e violaria o CHECK: normaliza aqui tambem.
              user.displayName || null,
              user.birthDate ?? null,
              user.guardianConsentAt ?? null,
              user.timezone,
              user.locale,
            ],
          );
          await conn.query(
            `INSERT INTO user_progress_state (user_id, daily_goal_xp) VALUES ($1, $2)`,
            [user.id, dailyGoalXp],
          );
          await insertSession(conn, session);
        });
      } catch (err) {
        // Dois cadastros simultaneos (mesmo e-mail ou mesmo sub do Google): o perdedor recebe 409, nunca 500.
        if (
          isUniqueViolation(err, 'uq_users_email') ||
          isUniqueViolation(err, 'uq_users_google_sub')
        ) {
          throw new AppError(409, 'EMAIL_TAKEN', 'Este e-mail ja esta cadastrado.');
        }
        throw err;
      }
    },

    findUserByEmail: (email) =>
      db.withConnection(async (conn) => {
        const r = await conn.query<UserRow>(
          `SELECT ${USER_COLUMNS} FROM users u WHERE u.email = $1`,
          [email],
        );
        const row = r.rows[0];
        return row ? toUser(row) : null;
      }),

    findUserByGoogleSub: (sub) =>
      db.withConnection(async (conn) => {
        const r = await conn.query<UserRow>(
          `SELECT ${USER_COLUMNS} FROM users u WHERE u.google_sub = $1`,
          [sub],
        );
        const row = r.rows[0];
        return row ? toUser(row) : null;
      }),

    createSession: (session, now) =>
      db.withTransaction(async (conn) => {
        await conn.query(
          `DELETE FROM sessions
            WHERE user_id = $1
              AND (revoked_at IS NOT NULL OR absolute_expires_at < $2 OR expires_at < $2)`,
          [session.userId, now],
        );
        await insertSession(conn, session);
      }),

    findSessionByTokenHash: (tokenHash) =>
      db.withConnection(async (conn) => {
        const r = await conn.query<
          UserRow & {
            session_id: string;
            last_seen_at: Date;
            expires_at: Date;
            absolute_expires_at: Date;
            revoked_at: Date | null;
          }
        >(
          `SELECT s.id AS session_id, s.last_seen_at, s.expires_at, s.absolute_expires_at,
                  s.revoked_at, ${USER_COLUMNS}
             FROM sessions s
             JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = $1`,
          [tokenHash],
        );
        const row = r.rows[0];
        if (!row) return null;
        const user = toUser(row);
        const session: SessionRecord = {
          id: row.session_id,
          userId: user.id,
          lastSeenAt: row.last_seen_at,
          expiresAt: row.expires_at,
          absoluteExpiresAt: row.absolute_expires_at,
          revokedAt: row.revoked_at,
        };
        return { session, user };
      }),

    touchSession: (sessionId, lastSeenAt, expiresAt) =>
      db.withTransaction(async (conn) => {
        await conn.query(
          `UPDATE sessions SET last_seen_at = $2, expires_at = $3
            WHERE id = $1 AND revoked_at IS NULL`,
          [sessionId, lastSeenAt, expiresAt],
        );
      }),

    revokeSession: (tokenHash, at) =>
      db.withTransaction(async (conn) => {
        await conn.query(
          `UPDATE sessions SET revoked_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL`,
          [tokenHash, at],
        );
      }),
  };
}
