import { randomUUID } from 'node:crypto';
import { KEY_MISMATCH } from '../account/types.js';
import { deletionHmac, type DeletionHmacKey } from '../account/executor.js';
import { generateRecoveryCodes, hashRecoveryCode } from '../admin/recovery.js';
import { sealSecret } from '../admin/seal.js';
import { base32Encode, generateTotpSecret, otpauthUri, verifyTotp } from '../admin/totp.js';
import type { AdminStore } from '../admin/types.js';
import type { PasswordHasher } from '../auth/password.js';
import type { AdminOpsStore } from '../repositories/admin-ops-repository.js';
import type { BootstrapIo } from './bootstrap.js';

export const MAX_TOTP_CONFIRM_ATTEMPTS = 3;
export const REAPPLY_BATCH = 500;

// ---------- verify-audit ----------
/** Imprime ok ou a primeira quebra da cadeia (so seq e motivo; nunca hash nem dado da linha). Codigo de saida: 0 ok, 1 quebra. */
export async function runVerifyAudit(
  store: AdminOpsStore,
  io: Pick<BootstrapIo, 'print'>,
): Promise<number> {
  const v = await store.verifyAudit(`cli-${randomUUID()}`);
  if (v.ok) {
    io.print(`auditoria: cadeia integra (${v.rows} linhas verificadas)`);
    return 0;
  }
  io.print(
    `auditoria: CADEIA QUEBRADA na linha chain_seq=${v.firstBreakSeq} (${v.reason}); ${v.rows} linhas no total`,
  );
  return 1;
}

// ---------- reset-totp ----------
export type ResetTotpOutcome =
  | { ok: true; sessionsRevoked: number }
  | { ok: false; reason: 'not_found' | 'not_active' | 'not_confirmed' | 'refused' };

export interface ResetTotpDeps {
  admin: Pick<AdminStore, 'lookup'>;
  ops: AdminOpsStore;
  hasher: PasswordHasher;
  totpKey: Buffer;
  io: BootstrapIo;
  now?: () => number;
}

/**
 * Novo segredo TOTP + 10 recovery codes para um admin existente. O novo segredo so vale depois de o operador digitar um codigo
 * dele (nao deixa o admin trancado para fora); a troca revoga todas as sessoes e e auditada pelo banco. O segredo e os codigos
 * saem UMA vez no terminal.
 */
export async function runResetTotp(email: string, deps: ResetTotpDeps): Promise<ResetTotpOutcome> {
  const { io } = deps;
  const now = deps.now ?? Date.now;
  const admin = await deps.admin.lookup(email.trim().toLowerCase());
  if (!admin) return { ok: false, reason: 'not_found' };
  if (!admin.isActivated || admin.isDisabled) return { ok: false, reason: 'not_active' };

  const secret = generateTotpSecret();
  io.print(
    [
      '',
      'Cadastre no app autenticador (aparece UMA vez; nao fica em log):',
      `  otpauth: ${otpauthUri(secret, email.trim().toLowerCase())}`,
      `  chave:   ${base32Encode(secret)}`,
      '',
    ].join('\n'),
  );
  let confirmed = false;
  for (let i = 0; i < MAX_TOTP_CONFIRM_ATTEMPTS && !confirmed; i += 1) {
    const code = (await io.readLine('Codigo de 6 digitos do app: ')).trim();
    confirmed = verifyTotp(secret, code, now()) !== null;
  }
  if (!confirmed) return { ok: false, reason: 'not_confirmed' };

  const codes = generateRecoveryCodes();
  const hashes = await Promise.all(codes.map((c) => hashRecoveryCode(deps.hasher, c)));
  const r = await deps.ops.resetTotp(
    admin.adminId,
    sealSecret(deps.totpKey, secret, admin.adminId),
    hashes,
    `cli-${randomUUID()}`,
  );
  if (!r.ok) return { ok: false, reason: r.code === 'ADMIN_NOT_ACTIVE' ? 'not_active' : 'refused' };
  io.print(
    [
      `TOTP redefinido; ${r.sessionsRevoked} sessao(oes) revogada(s). Codigos de recuperacao (uso unico; guarde fora do servidor, nao serao exibidos de novo):`,
      ...codes.map((c) => `  ${c}`),
      '',
    ].join('\n'),
  );
  return { ok: true, sessionsRevoked: r.sessionsRevoked };
}

// ---------- reapply-deletions ----------
export interface ReapplySummary {
  scanned: number;
  reapplied: number;
  denied: number;
  failed: number;
  /** Versoes de chave recusadas pelo banco (`key_mismatch`, V024): configuracao errada; so as versoes, nunca valores. */
  keyMismatchVersions: number[];
}

/**
 * Apos restaurar um backup, contas ja excluidas voltam. Para cada chave (versao) informada: calcula o HMAC do id de todos os
 * usuarios existentes, pergunta ao banco quais constam no ledger e reaplica a exclusao so dessas (o banco recusa o que nao
 * esta no ledger). Idempotente. Logs/saida: so contagens, nunca ids.
 */
export async function reapplyDeletions(
  ops: AdminOpsStore,
  keys: readonly DeletionHmacKey[],
): Promise<ReapplySummary> {
  const summary: ReapplySummary = {
    scanned: 0,
    reapplied: 0,
    denied: 0,
    failed: 0,
    keyMismatchVersions: [],
  };
  for (const key of keys) {
    let after: string | null = null;
    scan: for (;;) {
      const ids = await ops.listUserIds(after, REAPPLY_BATCH);
      if (ids.length === 0) break;
      after = ids[ids.length - 1] ?? null;
      summary.scanned += ids.length;
      const byHmac = new Map(ids.map((id) => [deletionHmac(id, key).toString('hex'), id]));
      const hits = await ops.ledgerMatch(
        key.version,
        ids.map((id) => deletionHmac(id, key)),
      );
      for (const h of hits) {
        const id = byHmac.get(h.toString('hex'));
        if (!id) continue;
        try {
          const r = await ops.reapplyDeletion(id, key.secret, key.version, `cli-${randomUUID()}`);
          if (r.ok) summary.reapplied += 1;
          else if (r.code === KEY_MISMATCH) {
            summary.keyMismatchVersions.push(key.version);
            break scan;
          } else summary.denied += 1;
        } catch {
          summary.failed += 1;
        }
      }
      if (ids.length < REAPPLY_BATCH) break;
    }
  }
  return summary;
}
