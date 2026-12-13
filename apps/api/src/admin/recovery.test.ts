import { describe, expect, it } from 'vitest';
import type { PasswordHasher } from '../auth/password.js';
import {
  findRecoveryHash,
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
} from './recovery.js';

const fakeHasher: PasswordHasher = {
  hash: async (p) => `h$${p}$${Math.random()}`,
  verify: async (h, p) => h.startsWith(`h$${p}$`),
  verifyDummy: async () => {},
};

describe('recovery codes', () => {
  it('gera 10 codigos unicos no formato XXXX-XXXX-XXXX sem caracteres ambiguos', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[A-HJKMNP-TV-Z2-9]{4}(-[A-HJKMNP-TV-Z2-9]{4}){2}$/);
  });

  it('normaliza caixa e separadores; o hash nunca e o codigo', async () => {
    expect(normalizeRecoveryCode(' abcd-efgh jkmn ')).toBe('ABCDEFGHJKMN');
    const h = await hashRecoveryCode(fakeHasher, 'ABCD-EFGH-JKMN');
    expect(h).not.toContain('-');
    expect(await findRecoveryHash(fakeHasher, [h], 'abcd efgh jkmn')).toBe(h);
  });

  it('acha o hash certo entre varios; recusa errado e tamanho invalido', async () => {
    const codes = generateRecoveryCodes(3);
    const hashes = await Promise.all(codes.map((c) => hashRecoveryCode(fakeHasher, c)));
    expect(await findRecoveryHash(fakeHasher, hashes, codes[1]!)).toBe(hashes[1]);
    expect(await findRecoveryHash(fakeHasher, hashes, 'AAAA-AAAA-AAAA')).toBeNull();
    expect(await findRecoveryHash(fakeHasher, hashes, '123456')).toBeNull();
  });
});
