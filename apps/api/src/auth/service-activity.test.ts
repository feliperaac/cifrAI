import {
  GoogleCompleteRequestSchema,
  GoogleLoginRequestSchema,
  LoginRequestSchema,
  RegisterRequestSchema,
} from '@cifrai/shared';
import { describe, expect, it } from 'vitest';
import type { RequestOrigin } from '../activity/types.js';
import type { AppError } from '../errors.js';
import { createMemoryActivityLog } from '../test-support/memory-activity-log.js';
import { createMemoryAuthStore } from '../test-support/memory-auth-store.js';
import type { PasswordHasher } from './password.js';
import { AuthService, SESSION_IDLE_MS } from './service.js';

const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const T0 = new Date('2026-01-01T12:00:00.000Z');
const ORIGIN: RequestOrigin = { ip: '203.0.113.9', userAgent: 'teste-ua/1.0' };
const PASSWORD = 'violao-no-colo-123';
const EMAIL = 'ana@example.invalid';

function setup() {
  const mem = createMemoryAuthStore();
  const activity = createMemoryActivityLog();
  let now = T0;
  let n = 0;
  const hasher: PasswordHasher = {
    hash: async (p) => `h:${p}`,
    verify: async (h, p) => h === `h:${p}`,
    verifyDummy: async () => {},
  };
  const svc = new AuthService({
    store: mem.store,
    hasher,
    sessionSecret: SECRET,
    activity: activity.log,
    googleVerifier: {
      verify: async () => ({ sub: 'g-1', email: 'gg@example.invalid', displayName: 'Gi' }),
    },
    now: () => now,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
    newToken: () => `tok${n}-${'x'.repeat(40)}`,
  });
  return {
    ...mem,
    ...activity,
    svc,
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
  };
}
type Ctx = ReturnType<typeof setup>;

const reg = (over: object = {}) =>
  RegisterRequestSchema.parse({
    email: EMAIL,
    password: PASSWORD,
    birthDate: '1990-01-15',
    ...over,
  });
const login = (password = PASSWORD, email = EMAIL, over: object = {}) =>
  LoginRequestSchema.parse({ email, password, ...over });
const registered = async (s: Ctx) => {
  const issued = await s.svc.register(reg(), ORIGIN);
  s.authEvents.length = 0;
  return issued;
};

describe('AuthService: user_auth_events', () => {
  it('register grava um evento com IP e UA, sem e-mail', async () => {
    const s = setup();
    const issued = await s.svc.register(reg({ delivery: 'token' }), ORIGIN);
    expect(s.authEvents).toEqual([
      {
        type: 'register',
        userId: issued.user.id,
        clientKind: 'native',
        ip: '203.0.113.9',
        userAgent: 'teste-ua/1.0',
      },
    ]);
    expect(JSON.stringify(s.authEvents)).not.toContain(EMAIL);
  });

  it('login ok e login com senha errada (conta existente) gravam login_ok e bad_password', async () => {
    const s = setup();
    const issued = await registered(s);
    await s.svc.login(login(), undefined, ORIGIN);
    await expect(s.svc.login(login('senha-errada-123'), undefined, ORIGIN)).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    expect(s.authEvents.map((e) => [e.type, e.reason, e.userId, e.clientKind])).toEqual([
      ['login_ok', undefined, issued.user.id, 'web'],
      ['login_failed', 'bad_password', issued.user.id, 'web'],
    ]);
  });

  it('e-mail desconhecido grava login_failed/unknown_email com user_id nulo e sem o e-mail', async () => {
    const s = setup();
    await expect(
      s.svc.login(login(PASSWORD, 'ninguem@example.invalid'), undefined, ORIGIN),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(s.authEvents).toEqual([
      {
        type: 'login_failed',
        reason: 'unknown_email',
        userId: null,
        clientKind: 'web',
        ...ORIGIN,
      },
    ]);
    expect(JSON.stringify(s.authEvents)).not.toContain('ninguem');
  });

  it('nenhum evento carrega senha, token de sessao nem e-mail', async () => {
    const s = setup();
    const issued = await registered(s);
    await s.svc.login(login(), undefined, ORIGIN);
    await s.svc.login(login('senha-errada-123'), undefined, ORIGIN).catch(() => {});
    await s.svc.logout(issued.token, ORIGIN, 'web');
    const dump = JSON.stringify(s.authEvents);
    for (const secret of [PASSWORD, 'senha-errada-123', issued.token, EMAIL]) {
      expect(dump).not.toContain(secret);
    }
  });

  it('logout grava um evento; repetir (sessao ja revogada) e token desconhecido nao gravam', async () => {
    const s = setup();
    const issued = await registered(s);
    await s.svc.logout(issued.token, ORIGIN, 'native');
    await s.svc.logout(issued.token, ORIGIN, 'native');
    await s.svc.logout('desconhecido-' + 'y'.repeat(30), ORIGIN, 'native');
    expect(s.authEvents.map((e) => [e.type, e.userId, e.clientKind])).toEqual([
      ['logout', issued.user.id, 'native'],
    ]);
  });

  it('trocar de conta no login revoga o cookie anterior sem gerar evento de logout', async () => {
    const s = setup();
    const issued = await registered(s);
    await s.svc.login(login(), issued.token, ORIGIN);
    expect(s.authEvents.map((e) => e.type)).toEqual(['login_ok']);
  });

  it('recordLoginRateLimited grava login_failed/rate_limited sem conta', async () => {
    const s = setup();
    await s.svc.recordLoginRateLimited(ORIGIN, 'token');
    expect(s.authEvents).toEqual([
      {
        type: 'login_failed',
        reason: 'rate_limited',
        userId: null,
        clientKind: 'native',
        ...ORIGIN,
      },
    ]);
  });
});

describe('AuthService: conta desativada e em exclusao', () => {
  it('senha certa em conta desativada: 403 ACCOUNT_DISABLED, sem sessao nova e com evento account_disabled', async () => {
    const s = setup();
    const issued = await registered(s);
    s.users.get(issued.user.id)!.disabledAt = T0;
    const before = s.sessions.size;
    await expect(s.svc.login(login(), undefined, ORIGIN)).rejects.toMatchObject({
      statusCode: 403,
      code: 'ACCOUNT_DISABLED',
    });
    expect(s.sessions.size).toBe(before);
    expect(s.authEvents).toEqual([
      {
        type: 'login_failed',
        reason: 'account_disabled',
        userId: issued.user.id,
        clientKind: 'web',
        ...ORIGIN,
      },
    ]);
  });

  it('senha certa em conta com exclusao agendada: 403 ACCOUNT_PENDING_DELETION (prevalece sobre desativada)', async () => {
    const s = setup();
    const issued = await registered(s);
    const u = s.users.get(issued.user.id)!;
    u.disabledAt = T0;
    u.deletionScheduledFor = new Date(T0.getTime() + 7 * 86_400_000);
    await expect(s.svc.login(login(), undefined, ORIGIN)).rejects.toMatchObject({
      statusCode: 403,
      code: 'ACCOUNT_PENDING_DELETION',
    });
    expect(s.authEvents[0]).toMatchObject({ type: 'login_failed', reason: 'account_disabled' });
  });

  it('senha ERRADA em conta desativada ou em exclusao e indistinguivel de conta normal', async () => {
    const s = setup();
    const issued = await registered(s);
    const wrong = async () => {
      try {
        await s.svc.login(login('senha-errada-123'), undefined, ORIGIN);
      } catch (e) {
        return e as AppError;
      }
      throw new Error('esperava falha');
    };
    const normal = await wrong();
    s.users.get(issued.user.id)!.disabledAt = T0;
    const disabled = await wrong();
    s.users.get(issued.user.id)!.deletionScheduledFor = T0;
    const pending = await wrong();
    for (const err of [disabled, pending]) {
      expect(err).toMatchObject({
        statusCode: normal.statusCode,
        code: 'INVALID_CREDENTIALS',
        message: normal.message,
      });
    }
    // O evento tambem nao denuncia o estado: continua bad_password.
    expect(s.authEvents.map((e) => e.reason)).toEqual([
      'bad_password',
      'bad_password',
      'bad_password',
    ]);
  });

  it('authenticate: sessao viva de conta desativada/em exclusao da 403; sessao revogada continua 401 (null)', async () => {
    const s = setup();
    const issued = await registered(s);
    expect(await s.svc.authenticate(issued.token)).not.toBeNull();
    s.users.get(issued.user.id)!.disabledAt = T0;
    await expect(s.svc.authenticate(issued.token)).rejects.toMatchObject({
      statusCode: 403,
      code: 'ACCOUNT_DISABLED',
    });
    s.users.get(issued.user.id)!.deletionScheduledFor = T0;
    await expect(s.svc.authenticate(issued.token)).rejects.toMatchObject({
      code: 'ACCOUNT_PENDING_DELETION',
    });
    await s.svc.logout(issued.token, ORIGIN, 'web');
    expect(await s.svc.authenticate(issued.token)).toBeNull();
  });

  it('authenticate: sessao expirada de conta desativada continua null (nao revela o estado)', async () => {
    const s = setup();
    const issued = await registered(s);
    s.users.get(issued.user.id)!.disabledAt = T0;
    s.advance(SESSION_IDLE_MS + 1000);
    expect(await s.svc.authenticate(issued.token)).toBeNull();
  });

  it('usuario normal segue intacto: login e authenticate funcionam', async () => {
    const s = setup();
    await registered(s);
    const again = await s.svc.login(login(), undefined, ORIGIN);
    expect((await s.svc.authenticate(again.token))?.user.email).toBe(EMAIL);
  });
});

describe('AuthService (Google): user_auth_events e conta bloqueada', () => {
  const googleLogin = (s: Ctx) =>
    s.svc.googleLogin(GoogleLoginRequestSchema.parse({ credential: 'cred' }), undefined, ORIGIN);
  const signUpWithGoogle = async (s: Ctx) => {
    const r = await googleLogin(s);
    if (r.status !== 'signup_required') throw new Error('esperava signup_required');
    const issued = await s.svc.googleComplete(
      GoogleCompleteRequestSchema.parse({ signupToken: r.signupToken, birthDate: '1990-01-15' }),
      ORIGIN,
    );
    return issued;
  };

  it('google_signup no cadastro e google_login nas entradas seguintes; signup_required nao grava', async () => {
    const s = setup();
    const first = await googleLogin(s);
    expect(first.status).toBe('signup_required');
    expect(s.authEvents).toEqual([]);
    const issued = await signUpWithGoogle(s);
    await googleLogin(s);
    expect(s.authEvents.map((e) => [e.type, e.userId, e.clientKind])).toEqual([
      ['google_signup', issued.user.id, 'web'],
      ['google_login', issued.user.id, 'web'],
    ]);
    expect(JSON.stringify(s.authEvents)).not.toContain('gg@example.invalid');
  });

  it('conta Google desativada ou em exclusao: 403 e evento account_disabled', async () => {
    const s = setup();
    const issued = await signUpWithGoogle(s);
    s.authEvents.length = 0;
    const u = s.users.get(issued.user.id)!;
    u.disabledAt = T0;
    await expect(googleLogin(s)).rejects.toMatchObject({
      statusCode: 403,
      code: 'ACCOUNT_DISABLED',
    });
    u.deletionScheduledFor = T0;
    await expect(googleLogin(s)).rejects.toMatchObject({ code: 'ACCOUNT_PENDING_DELETION' });
    expect(s.authEvents.map((e) => [e.type, e.reason])).toEqual([
      ['login_failed', 'account_disabled'],
      ['login_failed', 'account_disabled'],
    ]);
  });
});
