import { describe, expect, it } from 'vitest';
import {
  SIGNUP_TOKEN_TTL_MS,
  signSignupToken,
  verifySignupToken,
  type SignupClaims,
} from './signup-token.js';

const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const T0 = new Date('2026-06-01T12:00:00.000Z');
const claims: SignupClaims = { sub: 'g-1', email: 'a@example.invalid', displayName: 'Ana' };

describe('signupToken', () => {
  it('ida e volta preserva sub, e-mail e nome', () => {
    const t = signSignupToken(claims, SECRET, T0);
    expect(verifySignupToken(t, SECRET, T0)).toEqual(claims);
    expect(
      verifySignupToken(signSignupToken({ ...claims, displayName: null }, SECRET, T0), SECRET, T0)
        ?.displayName,
    ).toBeNull();
  });

  it('vale ate 10 minutos e expira exatamente no limite', () => {
    const t = signSignupToken(claims, SECRET, T0);
    expect(SIGNUP_TOKEN_TTL_MS).toBe(10 * 60 * 1000);
    expect(
      verifySignupToken(t, SECRET, new Date(T0.getTime() + SIGNUP_TOKEN_TTL_MS - 1)),
    ).not.toBeNull();
    expect(verifySignupToken(t, SECRET, new Date(T0.getTime() + SIGNUP_TOKEN_TTL_MS))).toBeNull();
  });

  it('rejeita outro segredo, payload alterado e formatos quebrados', () => {
    const t = signSignupToken(claims, SECRET, T0);
    const [p, s] = t.split('.') as [string, string];
    expect(verifySignupToken(t, `${SECRET}x`, T0)).toBeNull();
    const evil = Buffer.from(
      JSON.stringify({
        sub: 'g-2',
        email: 'b@example.invalid',
        name: null,
        exp: T0.getTime() + 1e9,
      }),
    ).toString('base64url');
    expect(verifySignupToken(`${evil}.${s}`, SECRET, T0)).toBeNull();
    for (const bad of ['', '.', 'a.b.c', p, `${p}.`, `.${s}`, `${p}.${s}.x`, `${p}.curta`]) {
      expect(verifySignupToken(bad, SECRET, T0), bad).toBeNull();
    }
  });

  it('um token valido nao serve como hash/assinatura de outro dominio (prefixo proprio)', () => {
    const t = signSignupToken(claims, SECRET, T0);
    const [p] = t.split('.') as [string];
    // HMAC puro do payload com o segredo (sem o prefixo de dominio) nao e aceito.
    expect(verifySignupToken(`${p}.${p}`, SECRET, T0)).toBeNull();
  });
});
