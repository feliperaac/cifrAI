import type { Database } from '../db/postgres.js';

export type OpsResult<T extends object = object> = ({ ok: true } & T) | { ok: false; code: string };

export interface AuditVerification {
  ok: boolean;
  rows: number;
  firstBreakSeq: number | null;
  reason: string | null;
}

/** Rotinas operacionais do back-office (V020), todas por funcoes `bo_*` e a view `admin_v_users`; as funcoes so-CLI rodam no pool `ops` (`cifrai_backoffice_ops`); a view
 * `admin_v_users` e lida no pool `reader` (`cifrai_backoffice`, so leitura). */
export interface AdminOpsStore {
  verifyAudit(requestId: string): Promise<AuditVerification>;
  resetTotp(
    adminId: string,
    totpSecretEnc: Buffer,
    recoveryCodeHashes: string[],
    requestId: string,
  ): Promise<OpsResult<{ sessionsRevoked: number }>>;
  /** Ids de usuarios existentes em ordem crescente, a partir de `afterId` (exclusivo). */
  listUserIds(afterId: string | null, limit: number): Promise<string[]>;
  /** Subconjunto dos HMACs que consta no ledger para a versao de chave. */
  ledgerMatch(keyVersion: number, hmacs: Buffer[]): Promise<Buffer[]>;
  /** O HMAC e calculado no banco (M1): recebe a chave, nunca logar parametros. */
  reapplyDeletion(
    userId: string,
    hmacKey: Buffer,
    keyVersion: number,
    requestId: string,
  ): Promise<OpsResult>;
}

export function createPostgresAdminOpsStore(db: Database, reader?: Database): AdminOpsStore {
  return {
    verifyAudit: (requestId) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{
          r: { ok: boolean; rows: number; first_break_seq: number | null; reason: string | null };
        }>(`SELECT cifrai.bo_audit_verify($1) AS r`, [requestId]);
        const o = r.rows[0]?.r;
        if (!o) throw new Error('bo_audit_verify sem resultado');
        return { ok: o.ok, rows: o.rows, firstBreakSeq: o.first_break_seq, reason: o.reason };
      }),

    resetTotp: (adminId, totpSecretEnc, hashes, requestId) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{
          r: { ok: boolean; code?: string; sessions_revoked?: number };
        }>(`SELECT cifrai.bo_admin_reset_totp($1::uuid, $2::bytea, $3::text[], $4) AS r`, [
          adminId,
          totpSecretEnc,
          hashes,
          requestId,
        ]);
        const o = r.rows[0]?.r;
        return o?.ok
          ? { ok: true as const, sessionsRevoked: o.sessions_revoked ?? 0 }
          : { ok: false as const, code: o?.code ?? 'UNKNOWN' };
      }),

    listUserIds: (afterId, limit) =>
      (reader ?? db).withConnection(async (conn) => {
        const r = await conn.query<{ id: string }>(
          `SELECT v.id FROM cifrai.admin_v_users v
            WHERE ($1::uuid IS NULL OR v.id > $1::uuid)
            ORDER BY v.id LIMIT $2::integer`,
          [afterId, limit],
        );
        return r.rows.map((x) => x.id);
      }),

    ledgerMatch: (keyVersion, hmacs) =>
      db.withConnection(async (conn) => {
        const r = await conn.query<{ m: Buffer }>(
          `SELECT m FROM cifrai.bo_deletion_ledger_match($1::smallint, $2::bytea[]) AS m`,
          [keyVersion, hmacs],
        );
        return r.rows.map((x) => x.m);
      }),

    reapplyDeletion: (userId, hmacKey, keyVersion, requestId) =>
      db.withTransaction(async (conn) => {
        const r = await conn.query<{ r: { ok: boolean; code?: string } }>(
          `SELECT cifrai.bo_reapply_deletion($1::uuid, $2::bytea, $3::smallint, $4) AS r`,
          [userId, hmacKey, keyVersion, requestId],
        );
        const o = r.rows[0]?.r;
        return o?.ok ? { ok: true as const } : { ok: false as const, code: o?.code ?? 'UNKNOWN' };
      }),
  };
}
