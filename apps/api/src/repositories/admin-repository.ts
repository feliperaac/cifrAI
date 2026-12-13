import { createAdminActions } from './admin-action-repository.js';
import { createAdminReads } from './admin-read-repository.js';
import { isUniqueViolation } from '../db/errors.js';
import type { Database } from '../db/postgres.js';
import {
  AdminEmailTakenError,
  type AdminGetResult,
  type AdminLookup,
  type AdminSessionRecord,
  type AdminStore,
} from '../admin/types.js';

interface BoJson {
  ok: boolean;
  code?: string;
  expires_at?: string;
  absolute_expires_at?: string;
  admin_id?: string;
  email?: string;
  role?: string;
  totp_secret_enc_b64?: string | null;
  stepup_at?: string | null;
  last_login_at?: string | null;
  created_at?: string;
}

/**
 * Repositorio do back-office. Conexao SEMPRE do papel `cifrai_backoffice` (pool proprio, ver `server.ts`): so executa
 * funcoes `bo_*`. `withTransaction` da COMMIT quando a funcao devolve `{ok:false}` (auditoria `denied` persiste) e
 * ROLLBACK so se ela lancar excecao (falha no meio desfaz acao e auditoria juntas).
 */
export function createPostgresAdminStore(db: Database): AdminStore {
  const roleOf = (r: string): 'owner' | 'viewer' => (r === 'viewer' ? 'viewer' : 'owner');
  return {
    ...createAdminReads(db),
    ...createAdminActions(db),
    getAdmin: (adminId, sessionId, ctx) =>
      db.withTransaction(async (conn): Promise<AdminGetResult> => {
        const r = await conn.query<{ r: BoJson }>(
          `SELECT cifrai.bo_admin_get($1::uuid, $2::uuid, $3::text, $4::inet, $5::text) AS r`,
          [adminId, sessionId, ctx.requestId, ctx.ip, ctx.userAgent],
        );
        const j = r.rows[0]?.r;
        if (!j?.ok || !j.admin_id || !j.email || !j.created_at) {
          return { ok: false, code: j?.code ?? 'UNKNOWN' };
        }
        return {
          ok: true,
          adminId: j.admin_id,
          email: j.email,
          role: roleOf(j.role ?? ''),
          totpSecretEnc: j.totp_secret_enc_b64
            ? Buffer.from(j.totp_secret_enc_b64, 'base64')
            : null,
          stepupAt: j.stepup_at ? new Date(j.stepup_at) : null,
          lastLoginAt: j.last_login_at ? new Date(j.last_login_at) : null,
          createdAt: new Date(j.created_at),
        };
      }),

    lookup: (email) =>
      db.withConnection(async (conn) => {
        const r = await conn.query<{
          admin_id: string;
          password_hash: string;
          admin_role: string;
          totp_secret_enc: Buffer | null;
          recovery_code_hashes: string[];
          is_activated: boolean;
          is_disabled: boolean;
        }>(
          `SELECT admin_id, password_hash, admin_role, totp_secret_enc, recovery_code_hashes, is_activated, is_disabled
             FROM cifrai.bo_login_lookup($1::text)`,
          [email],
        );
        const x = r.rows[0];
        if (!x) return null;
        const out: AdminLookup = {
          adminId: x.admin_id,
          passwordHash: x.password_hash,
          role: roleOf(x.admin_role),
          totpSecretEnc: x.totp_secret_enc,
          recoveryCodeHashes: x.recovery_code_hashes,
          isActivated: x.is_activated,
          isDisabled: x.is_disabled,
        };
        return out;
      }),

    recordFailedLogin: (adminId, outcome, ctx) =>
      db.withTransaction(async (conn) => {
        await conn.query(
          `SELECT cifrai.bo_login_record_attempt($1::uuid, $2::text, $3::text, $4::inet, $5::text)`,
          [adminId, outcome, ctx.requestId, ctx.ip, ctx.userAgent],
        );
      }),

    acceptTotpStep: (adminId, step) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ ok: boolean }>(
          `SELECT cifrai.bo_totp_accept_step($1::uuid, $2::bigint) AS ok`,
          [adminId, step],
        );
        return r.rows[0]?.ok === true;
      }),

    consumeRecoveryCode: (adminId, hash, ctx) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ ok: boolean }>(
          `SELECT cifrai.bo_recovery_code_consume($1::uuid, $2::text, $3::text, $4::inet, $5::text) AS ok`,
          [adminId, hash, ctx.requestId, ctx.ip, ctx.userAgent],
        );
        return r.rows[0]?.ok === true;
      }),

    createSession: (adminId, sessionId, tokenHash, ctx) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ r: BoJson }>(
          `SELECT cifrai.bo_session_create($1::uuid, $2::uuid, $3::bytea, $4::text, $5::inet, $6::text) AS r`,
          [adminId, sessionId, tokenHash, ctx.requestId, ctx.ip, ctx.userAgent],
        );
        const j = r.rows[0]?.r;
        if (!j || !j.ok || !j.expires_at || !j.absolute_expires_at) {
          return { ok: false as const, code: j?.code ?? 'UNKNOWN' };
        }
        return {
          ok: true as const,
          idleExpiresAt: new Date(j.expires_at),
          absoluteExpiresAt: new Date(j.absolute_expires_at),
        };
      }),

    validateSession: (tokenHash) =>
      db.withConnection(async (conn) => {
        const r = await conn.query<{
          session_id: string;
          admin_id: string;
          admin_role: string;
          stepup_at: Date | null;
          idle_expires_at: Date;
          absolute_expires_at: Date;
        }>(
          `SELECT session_id, admin_id, admin_role, stepup_at, idle_expires_at, absolute_expires_at
             FROM cifrai.bo_session_validate($1::bytea)`,
          [tokenHash],
        );
        const x = r.rows[0];
        if (!x) return null;
        const out: AdminSessionRecord = {
          sessionId: x.session_id,
          adminId: x.admin_id,
          role: roleOf(x.admin_role),
          stepupAt: x.stepup_at,
          idleExpiresAt: x.idle_expires_at,
          absoluteExpiresAt: x.absolute_expires_at,
        };
        return out;
      }),

    revokeSession: (adminId, sessionId, ctx) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ ok: boolean }>(
          `SELECT cifrai.bo_session_revoke($1::uuid, $2::uuid, $3::text, $4::inet, $5::text) AS ok`,
          [adminId, sessionId, ctx.requestId, ctx.ip, ctx.userAgent],
        );
        return r.rows[0]?.ok === true;
      }),

    stepUp: (adminId, sessionId, totpStep, ctx) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ r: BoJson }>(
          `SELECT cifrai.bo_session_stepup($1::uuid, $2::uuid, $3::bigint, $4::text, $5::inet, $6::text) AS r`,
          [adminId, sessionId, totpStep, ctx.requestId, ctx.ip, ctx.userAgent],
        );
        const j = r.rows[0]?.r;
        return j?.ok ? { ok: true as const } : { ok: false as const, code: j?.code ?? 'UNKNOWN' };
      }),

    async createAccount(email, passwordHash, requestId) {
      try {
        return await db.withTransaction(async (conn) => {
          const r = await conn.query<{ id: string }>(
            `SELECT cifrai.bo_account_create($1::text, $2::text, $3::text) AS id`,
            [email, passwordHash, requestId],
          );
          const id = r.rows[0]?.id;
          if (!id) throw new Error('bo_account_create sem retorno');
          return id;
        });
      } catch (err) {
        if (isUniqueViolation(err, 'uq_admin_accounts_email')) throw new AdminEmailTakenError();
        throw err;
      }
    },

    activateAccount: (adminId, totpSecretEnc, recoveryCodeHashes, requestId) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ ok: boolean }>(
          `SELECT cifrai.bo_account_activate($1::uuid, $2::bytea, $3::text[], $4::text) AS ok`,
          [adminId, totpSecretEnc, recoveryCodeHashes, requestId],
        );
        return r.rows[0]?.ok === true;
      }),

    currentUser: () =>
      db.withConnection(async (conn) => {
        const r = await conn.query<{ u: string }>(`SELECT current_user::text AS u`);
        return r.rows[0]?.u ?? '';
      }),
  };
}
