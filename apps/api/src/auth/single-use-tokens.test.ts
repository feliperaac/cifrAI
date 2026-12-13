import { describe, expect, it } from 'vitest';
import type { GoogleVerifier } from './google.js';
import { SINGLE_USE_TTL_MS, UsedTokenCache, withSingleUseReauth } from './single-use-tokens.js';

const identity = { sub: 'g-1', email: 'a@example.invalid', displayName: null };
const inner: GoogleVerifier = { verify: async () => identity };

describe('UsedTokenCache', () => {
  it('claim aceita uma vez e recusa a repeticao dentro do TTL; depois do TTL o iat que reprova', () => {
    let t = 0;
    const c = new UsedTokenCache(SINGLE_USE_TTL_MS, () => t);
    expect(SINGLE_USE_TTL_MS).toBeGreaterThanOrEqual((300 + 5) * 1000);
    expect(c.claim('tok')).toBe(true);
    expect(c.claim('tok')).toBe(false);
    expect(c.claim('outro')).toBe(true);
    t = SINGLE_USE_TTL_MS + 1;
    expect(c.claim('tok')).toBe(true);
  });

  it('mark (login) nao recusa o proprio login mas impede o uso do mesmo token na reautenticacao', () => {
    const c = new UsedTokenCache();
    c.mark('tok');
    c.mark('tok');
    expect(c.claim('tok')).toBe(false);
  });
});

describe('withSingleUseReauth', () => {
  it('token do login nao serve para reautenticar; reautenticacao so vale uma vez', async () => {
    const v = withSingleUseReauth(inner, new UsedTokenCache());
    await v.verify('login-token'); // login repetido (retry de rede) segue permitido
    await v.verify('login-token');
    await expect(v.verify('login-token', { maxAgeSeconds: 300 })).rejects.toMatchObject({
      statusCode: 401,
      code: 'REAUTH_REQUIRED',
    });
    await expect(v.verify('fresh', { maxAgeSeconds: 300 })).resolves.toEqual(identity);
    await expect(v.verify('fresh', { maxAgeSeconds: 300 })).rejects.toMatchObject({
      code: 'REAUTH_REQUIRED',
    });
  });

  it('token invalido (verify falha) nao e registrado', async () => {
    let fail = true;
    const flaky: GoogleVerifier = {
      verify: async () => {
        if (fail) throw new Error('invalid');
        return identity;
      },
    };
    const v = withSingleUseReauth(flaky, new UsedTokenCache());
    await expect(v.verify('t', { maxAgeSeconds: 300 })).rejects.toThrow('invalid');
    fail = false;
    await expect(v.verify('t', { maxAgeSeconds: 300 })).resolves.toEqual(identity);
  });
});
