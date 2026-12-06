import { GoogleCompleteRequestSchema, GoogleLoginRequestSchema } from '@cifrai/shared';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../errors.js';
import { createMemoryAuthStore } from '../test-support/memory-auth-store.js';
import type { GoogleIdentity, GoogleVerifier } from './google.js';
import type { PasswordHasher } from './password.js';
import { AuthService } from './service.js';
import { SIGNUP_TOKEN_TTL_MS } from './signup-token.js';

const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
// 2026-06-15: dia fixo para as bordas de aniversario.
const T0 = new Date('2026-06-15T12:00:00.000Z');

const identity: GoogleIdentity = { sub: 'g-1', email: 'ana@example.invalid', displayName: 'Ana' };

function setup(verify: GoogleVerifier['verify'] = async () => identity, withGoogle = true) {
  const mem = createMemoryAuthStore();
  let now = T0;
  let n = 0;
  const hasher: PasswordHasher = {
    hash: async (p) => `h:${p}`,
    verify: async (h, p) => h === `h:${p}`,
    verifyDummy: async () => {},
  };
  const verifySpy = vi.fn(verify);
  const svc = new AuthService({
    store: mem.store,
    hasher,
    sessionSecret: SECRET,
    ...(withGoogle ? { googleVerifier: { verify: verifySpy } } : {}),
    now: () => now,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  });
  return { ...mem, svc, verifySpy, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
}

const loginReq = () => GoogleLoginRequestSchema.parse({ credential: 'cred' });
const completeReq = (signupToken: string, over: object = {}) =>
  GoogleCompleteRequestSchema.parse({ signupToken, birthDate: '1990-01-15', ...over });

const signup = async (s: ReturnType<typeof setup>) => {
  const r = await s.svc.googleLogin(loginReq());
  if (r.status !== 'signup_required') throw new Error('esperava signup_required');
  return r.signupToken;
};

describe('AuthService (Google), com verificador falso', () => {
  it('sem verificador configurado: 503 GOOGLE_NOT_CONFIGURED nas duas operacoes', async () => {
    const s = setup(undefined, false);
    await expect(s.svc.googleLogin(loginReq())).rejects.toMatchObject({
      statusCode: 503,
      code: 'GOOGLE_NOT_CONFIGURED',
    });
    await expect(s.svc.googleComplete(completeReq('x.y'))).rejects.toMatchObject({
      code: 'GOOGLE_NOT_CONFIGURED',
    });
  });

  it('erro do verificador sobe intacto e nada e gravado', async () => {
    const s = setup(async () => {
      throw new AppError(401, 'GOOGLE_TOKEN_INVALID', 'x');
    });
    await expect(s.svc.googleLogin(loginReq())).rejects.toMatchObject({
      code: 'GOOGLE_TOKEN_INVALID',
    });
    expect(s.users.size).toBe(0);
  });

  it('sub novo: signup_required e nenhum usuario nem sessao gravados', async () => {
    const s = setup();
    const r = await s.svc.googleLogin(loginReq());
    expect(r).toMatchObject({
      status: 'signup_required',
      profile: { email: 'ana@example.invalid', displayName: 'Ana' },
    });
    expect(s.users.size).toBe(0);
    expect(s.sessions.size).toBe(0);
  });

  it('complete cria a conta sem senha e logo depois o login por sub autentica', async () => {
    const s = setup();
    const issued = await s.svc.googleComplete(completeReq(await signup(s)));
    const stored = [...s.users.values()][0]!;
    expect(stored).toMatchObject({
      googleSub: 'g-1',
      passwordHash: null,
      birthDate: '1990-01-15',
      guardianConsentAt: null,
      displayName: 'Ana',
    });
    expect(JSON.stringify(issued.user)).not.toContain('1990');
    const again = await s.svc.googleLogin(loginReq());
    expect(again.status).toBe('authenticated');
  });

  it('bordas de idade: 13 anos na vespera dos 13 e 403; no dia, 422 sem consentimento', async () => {
    const s = setup();
    const token = await signup(s);
    // Hoje 2026-06-15: nasceu em 2013-06-16 -> 12 anos; em 2013-06-15 -> 13 anos.
    await expect(
      s.svc.googleComplete(completeReq(token, { birthDate: '2013-06-16', guardianConsent: true })),
    ).rejects.toMatchObject({ statusCode: 403, code: 'AGE_NOT_ALLOWED' });
    await expect(
      s.svc.googleComplete(completeReq(token, { birthDate: '2013-06-15' })),
    ).rejects.toMatchObject({ statusCode: 422, code: 'GUARDIAN_CONSENT_REQUIRED' });
    expect(s.users.size).toBe(0);
    await s.svc.googleComplete(
      completeReq(token, { birthDate: '2013-06-15', guardianConsent: true }),
    );
    expect([...s.users.values()][0]!.guardianConsentAt).toEqual(T0);
  });

  it('bordas de 18 anos: na vespera exige consentimento; no dia nao grava', async () => {
    const s = setup();
    const token = await signup(s);
    await expect(
      s.svc.googleComplete(completeReq(token, { birthDate: '2008-06-16' })),
    ).rejects.toMatchObject({ code: 'GUARDIAN_CONSENT_REQUIRED' });
    await s.svc.googleComplete(
      completeReq(token, { birthDate: '2008-06-15', guardianConsent: true }),
    );
    expect([...s.users.values()][0]!.guardianConsentAt).toBeNull();
  });

  it('signupToken: expira em 10 min e e invalido se adulterado', async () => {
    const s = setup();
    const token = await signup(s);
    await expect(s.svc.googleComplete(completeReq(`${token}x`))).rejects.toMatchObject({
      statusCode: 401,
      code: 'SIGNUP_TOKEN_INVALID',
    });
    s.advance(SIGNUP_TOKEN_TTL_MS);
    await expect(s.svc.googleComplete(completeReq(token))).rejects.toMatchObject({
      code: 'SIGNUP_TOKEN_INVALID',
    });
    expect(s.users.size).toBe(0);
  });

  it('complete nao chama o Google de novo (a prova de identidade e o signupToken)', async () => {
    const s = setup();
    const token = await signup(s);
    expect(s.verifySpy).toHaveBeenCalledTimes(1);
    await s.svc.googleComplete(completeReq(token));
    expect(s.verifySpy).toHaveBeenCalledTimes(1);
  });

  it('e-mail de conta com senha: 409 no login e no complete, sem vincular', async () => {
    const s = setup();
    const token = await signup(s);
    await s.svc.register({
      email: 'ana@example.invalid',
      password: 'violao-no-colo-123',
      displayName: undefined,
      birthDate: '1990-01-15',
      guardianConsent: false,
      timezone: 'America/Rio_Branco',
      delivery: 'cookie',
    });
    await expect(s.svc.googleLogin(loginReq())).rejects.toMatchObject({ code: 'EMAIL_TAKEN' });
    await expect(s.svc.googleComplete(completeReq(token))).rejects.toMatchObject({
      statusCode: 409,
      code: 'EMAIL_TAKEN',
    });
    expect([...s.users.values()].every((u) => u.googleSub === null)).toBe(true);
  });

  it('login Google com cookie anterior revoga a sessao antiga', async () => {
    const s = setup();
    await s.svc.googleComplete(completeReq(await signup(s), { delivery: 'token' }));
    const first = await s.svc.googleLogin(loginReq());
    if (first.status !== 'authenticated') throw new Error('x');
    const second = await s.svc.googleLogin(loginReq(), first.issued.token);
    expect(second.status).toBe('authenticated');
    expect(await s.svc.authenticate(first.issued.token)).toBeNull();
  });
});
