import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { deletionHmac } from '../account/executor.js';
import { openSecret } from '../admin/seal.js';
import { hotp, totpStep } from '../admin/totp.js';
import type { PasswordHasher } from '../auth/password.js';
import type { AdminOpsStore, AuditVerification } from '../repositories/admin-ops-repository.js';
import type { BootstrapIo } from './bootstrap.js';
import { loadDeletionKeys } from './deletion-keys.js';
import { REAPPLY_BATCH, reapplyDeletions, runResetTotp, runVerifyAudit } from './ops.js';

const hasher: PasswordHasher = {
  hash: async (p) => `h$${p}`,
  verify: async (h, p) => h === `h$${p}`,
  verifyDummy: async () => {},
};
const NOW = 1_800_000_000_000;
const ADMIN_ID = '11111111-1111-4111-8111-111111111111';

const stub = (over: Partial<AdminOpsStore>): AdminOpsStore => ({
  verifyAudit: async () => ({ ok: true, rows: 0, firstBreakSeq: null, reason: null }),
  resetTotp: async () => ({ ok: true, sessionsRevoked: 0 }),
  listUserIds: async () => [],
  ledgerMatch: async () => [],
  reapplyDeletion: async () => ({ ok: true }),
  ...over,
});

describe('verify-audit', () => {
  const printTo = () => {
    const out: string[] = [];
    return { io: { print: (t: string) => out.push(t) }, out };
  };
  it('cadeia integra: exit 0 e so contagem', async () => {
    const p = printTo();
    const v: AuditVerification = { ok: true, rows: 42, firstBreakSeq: null, reason: null };
    expect(await runVerifyAudit(stub({ verifyAudit: async () => v }), p.io)).toBe(0);
    expect(p.out.join('')).toContain('integra (42 linhas');
  });
  it('quebra: exit 1 com a primeira linha e o motivo', async () => {
    const p = printTo();
    const v: AuditVerification = {
      ok: false,
      rows: 9,
      firstBreakSeq: 5,
      reason: 'ROW_HASH_MISMATCH',
    };
    expect(await runVerifyAudit(stub({ verifyAudit: async () => v }), p.io)).toBe(1);
    expect(p.out.join('')).toContain('chain_seq=5 (ROW_HASH_MISMATCH)');
  });
});

describe('reset-totp', () => {
  const secretOf = (printed: string) => {
    const b32 = /chave:\s+([A-Z2-7]+)/.exec(printed)![1]!;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0;
    let val = 0;
    const bytes: number[] = [];
    for (const ch of b32) {
      val = (val << 5) | alphabet.indexOf(ch);
      bits += 5;
      if (bits >= 8) {
        bytes.push((val >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }
    return Buffer.from(bytes);
  };
  const setup = (confirm: boolean, activated = true) => {
    const out: string[] = [];
    let secret = Buffer.alloc(0);
    const io: BootstrapIo = {
      readPassword: async () => '',
      readLine: async () => (confirm ? hotp(secret, totpStep(NOW)) : '000000'),
      print: (t) => {
        out.push(t);
        if (t.includes('chave:')) secret = secretOf(t);
      },
    };
    const calls: { adminId: string; enc: Buffer; hashes: string[] }[] = [];
    const ops = stub({
      resetTotp: async (adminId, enc, hashes) => {
        calls.push({ adminId, enc, hashes });
        return { ok: true, sessionsRevoked: 2 };
      },
    });
    const admin = {
      lookup: async () => ({
        adminId: ADMIN_ID,
        passwordHash: 'x',
        role: 'owner' as const,
        totpSecretEnc: null,
        recoveryCodeHashes: [],
        isActivated: activated,
        isDisabled: false,
      }),
    };
    return { io, out, calls, ops, admin, key: randomBytes(32), secret: () => secret };
  };

  it('confirmado: troca o segredo (cifrado com o admin como AAD), 10 hashes, imprime codigos uma vez', async () => {
    const t = setup(true);
    const r = await runResetTotp('Dono@Example.invalid', {
      admin: t.admin,
      ops: t.ops,
      hasher,
      totpKey: t.key,
      io: t.io,
      now: () => NOW,
    });
    expect(r).toEqual({ ok: true, sessionsRevoked: 2 });
    expect(t.calls).toHaveLength(1);
    expect(openSecret(t.key, t.calls[0]!.enc, ADMIN_ID)?.equals(t.secret())).toBe(true);
    expect(t.calls[0]!.hashes).toHaveLength(10);
    expect(t.calls[0]!.hashes.every((h) => h.startsWith('h$'))).toBe(true);
    expect(t.out.join('\n')).toMatch(/[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/);
  });

  it('codigo errado 3x: nada e alterado', async () => {
    const t = setup(false);
    const r = await runResetTotp('dono@example.invalid', {
      admin: t.admin,
      ops: t.ops,
      hasher,
      totpKey: t.key,
      io: t.io,
      now: () => NOW,
    });
    expect(r).toEqual({ ok: false, reason: 'not_confirmed' });
    expect(t.calls).toHaveLength(0);
  });

  it('inexistente ou nao ativado: recusa antes de mostrar segredo', async () => {
    const t = setup(true, false);
    const deps = { ops: t.ops, hasher, totpKey: t.key, io: t.io, now: () => NOW };
    expect(await runResetTotp('x@example.invalid', { ...deps, admin: t.admin })).toEqual({
      ok: false,
      reason: 'not_active',
    });
    expect(
      await runResetTotp('x@example.invalid', { ...deps, admin: { lookup: async () => null } }),
    ).toEqual({ ok: false, reason: 'not_found' });
    expect(t.out).toHaveLength(0);
  });
});

describe('reapply-deletions', () => {
  const key = { secret: Buffer.alloc(32, 9), version: 3 };
  const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

  it('reaplica so os ids cujo HMAC esta no ledger, em lotes, e conta recusas e falhas', async () => {
    const all = Array.from({ length: REAPPLY_BATCH + 3 }, (_, i) => uuid(i + 1));
    const inLedger = new Set([all[1]!, all[REAPPLY_BATCH + 1]!, all[REAPPLY_BATCH + 2]!]);
    const ledger = new Set([...inLedger].map((id) => deletionHmac(id, key).toString('hex')));
    const applied: string[] = [];
    const ops = stub({
      listUserIds: async (after, limit) => {
        const start = after ? all.indexOf(after) + 1 : 0;
        return all.slice(start, start + limit);
      },
      ledgerMatch: async (version, hmacs) => {
        expect(version).toBe(3);
        return hmacs.filter((h) => ledger.has(h.toString('hex')));
      },
      reapplyDeletion: async (id, hmacKey, version) => {
        expect(hmacKey.equals(key.secret)).toBe(true);
        expect(version).toBe(3);
        applied.push(id);
        if (id === all[REAPPLY_BATCH + 1]) return { ok: false, code: 'USER_NOT_FOUND' };
        if (id === all[REAPPLY_BATCH + 2]) throw new Error('boom');
        return { ok: true };
      },
    });
    const s = await reapplyDeletions(ops, [key]);
    expect(s).toEqual({
      scanned: REAPPLY_BATCH + 3,
      reapplied: 1,
      denied: 1,
      failed: 1,
      keyMismatchVersions: [],
    });
    expect(new Set(applied)).toEqual(inLedger);
  });

  it('key_mismatch: para a varredura dessa versao, registra so a versao e segue para as outras chaves', async () => {
    let calls = 0;
    const versions: number[] = [];
    const ops = stub({
      listUserIds: async (after) => (after ? [] : [uuid(1), uuid(2)]),
      ledgerMatch: async (v, hmacs) => {
        versions.push(v);
        return hmacs;
      },
      reapplyDeletion: async () => {
        calls += 1;
        return { ok: false, code: 'key_mismatch' };
      },
    });
    const s = await reapplyDeletions(ops, [key, { secret: Buffer.alloc(32, 1), version: 1 }]);
    expect(calls).toBe(2); // 1 por chave: nao repete para os demais ids
    expect(versions).toEqual([3, 1]);
    expect(s).toMatchObject({ reapplied: 0, denied: 0, failed: 0, keyMismatchVersions: [3, 1] });
  });

  it('varre uma vez por chave (versoes antigas)', async () => {
    const versions: number[] = [];
    const ops = stub({
      listUserIds: async (after) => (after ? [] : [uuid(1)]),
      ledgerMatch: async (v) => {
        versions.push(v);
        return [];
      },
    });
    await reapplyDeletions(ops, [key, { secret: Buffer.alloc(32, 1), version: 1 }]);
    expect(versions).toEqual([3, 1]);
  });
});

describe('loadDeletionKeys', () => {
  const b64 = (n: number) => Buffer.alloc(40, n).toString('base64');
  it('chave atual + antigas por versao, sem duplicar', () => {
    const keys = loadDeletionKeys({
      DELETION_HMAC_KEY: b64(1),
      DELETION_HMAC_KEY_VERSION: '2',
      DELETION_HMAC_KEY_V1: b64(2),
      DELETION_HMAC_KEY_V2: b64(3),
    });
    expect(keys.map((k) => k.version)).toEqual([2, 1]);
    expect(keys[0]!.secret.equals(Buffer.alloc(40, 1))).toBe(true);
  });
  it('recusa chave ausente/curta sem vazar o valor', () => {
    expect(() => loadDeletionKeys({})).toThrow(/versao 1/);
    expect(() =>
      loadDeletionKeys({ DELETION_HMAC_KEY: Buffer.alloc(8).toString('base64') }),
    ).toThrow(/invalida/);
  });
});
