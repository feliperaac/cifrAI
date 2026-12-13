import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { openSecret } from '../admin/seal.js';
import { hotp, totpStep } from '../admin/totp.js';
import type { PasswordHasher } from '../auth/password.js';
import { MemoryAdminStore } from '../test-support/memory-admin-store.js';
import { runBootstrap, type BootstrapIo } from './bootstrap.js';

const hasher: PasswordHasher = {
  hash: async (p) => `h$${p}`,
  verify: async (h, p) => h === `h$${p}`,
  verifyDummy: async () => {},
};
const PASSWORD = 'senha-de-bootstrap-longa';
const NOW = 1_800_000_000_000;

function script(passwords: string[], codeFor: (otpauth: string) => string[]) {
  const out: string[] = [];
  const queue = [...passwords];
  let codes: string[] = [];
  const io: BootstrapIo = {
    readPassword: async () => queue.shift() ?? '',
    readLine: async () => codes.shift() ?? '',
    print: (t) => {
      out.push(t);
      if (t.includes('otpauth:')) codes = codeFor(t);
    },
  };
  return { io, out: () => out.join('\n') };
}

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
const correctCode = (printed: string) => [hotp(secretOf(printed), totpStep(NOW))];

const run = (store: MemoryAdminStore, email: string, io: BootstrapIo, totpKey = randomBytes(32)) =>
  runBootstrap(email, { store, hasher, totpKey, io, now: () => NOW });

describe('admin bootstrap (CLI)', () => {
  it('cria o admin, cifra o segredo, grava 10 hashes e imprime segredo e codigos uma vez', async () => {
    const store = new MemoryAdminStore(() => NOW);
    const totpKey = randomBytes(32);
    const s = script([PASSWORD, PASSWORD], correctCode);
    const r = await run(store, ' Dono@Example.invalid ', s.io, totpKey);
    expect(r.ok).toBe(true);
    const acct = store.accounts.get('dono@example.invalid')!;
    expect(acct.isActivated).toBe(true);
    expect(acct.passwordHash).toBe(`h$${PASSWORD}`);
    expect(acct.recoveryCodeHashes).toHaveLength(10);
    const printed = s.out();
    expect(openSecret(totpKey, acct.totpSecretEnc!, acct.adminId)?.equals(secretOf(printed))).toBe(
      true,
    );
    expect((printed.match(/^ {2}[A-Z0-9]{4}(-[A-Z0-9]{4}){2}$/gm) ?? []).length).toBe(10);
    expect(printed).not.toContain(PASSWORD);
    for (const h of acct.recoveryCodeHashes) expect(printed.includes(h)).toBe(false);
  });

  it.each([
    ['curta', ['curta', 'curta'], 'weak_password'],
    ['comum', ['password1234', 'password1234'], 'weak_password'],
    ['nao confere', [PASSWORD, `${PASSWORD}x`], 'password_mismatch'],
  ])('recusa senha %s sem criar conta', async (_n, pw, reason) => {
    const store = new MemoryAdminStore(() => NOW);
    const r = await run(store, 'a@example.invalid', script(pw, correctCode).io);
    expect(r).toEqual({ ok: false, reason });
    expect(store.accounts.size).toBe(0);
  });

  it('e-mail invalido: recusa antes de pedir a senha', async () => {
    const store = new MemoryAdminStore(() => NOW);
    const r = await run(store, 'nao-e-email', script([PASSWORD], correctCode).io);
    expect(r).toEqual({ ok: false, reason: 'invalid_email' });
  });

  it('TOTP nao confirmado em 3 tentativas: nenhuma conta e criada (nem inativa)', async () => {
    const store = new MemoryAdminStore(() => NOW);
    const s = script([PASSWORD, PASSWORD], () => ['000000', '111111', '222222']);
    expect(await run(store, 'a@example.invalid', s.io)).toEqual({
      ok: false,
      reason: 'not_confirmed',
    });
    expect(store.accounts.size).toBe(0);
  });

  it('e-mail ja cadastrado: email_taken', async () => {
    const store = new MemoryAdminStore(() => NOW);
    await run(store, 'a@example.invalid', script([PASSWORD, PASSWORD], correctCode).io);
    const r = await run(store, 'a@example.invalid', script([PASSWORD, PASSWORD], correctCode).io);
    expect(r).toEqual({ ok: false, reason: 'email_taken' });
  });
});
