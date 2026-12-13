import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import type { PasswordHasher } from '../auth/password.js';
import type { Database } from '../db/postgres.js';
import { MemoryAdminStore } from '../test-support/memory-admin-store.js';
import { createRequireStepUp } from './plugin.js';
import { hashRecoveryCode } from './recovery.js';
import { sealSecret } from './seal.js';
import { AdminAuthService } from './service.js';
import { hotp, totpStep } from './totp.js';

const ORIGIN = 'https://admin.test';
const HOST = 'admin.test';
const PASSWORD = 'senha-do-admin-muito-longa';
const EMAIL = 'dono@example.invalid';
const T0 = 1_800_000_000_000;

const hasher: PasswordHasher = {
  hash: async (p) => `h$${p}`,
  verify: async (h, p) => h === `h$${p}`,
  verifyDummy: async () => {},
};
const unused = async (): Promise<never> => {
  throw new Error('sem banco');
};
const fakeDb: Database = {
  ping: async () => {},
  withConnection: unused,
  withTransaction: unused,
  close: async () => {},
};
const baseConfig = {
  logLevel: 'info',
  readyTimeoutMs: 200,
  sessionSecret: 'segredo-de-teste-com-mais-de-32-caracteres',
  trustProxy: false,
  allowedOrigins: [] as string[],
} as const;

async function setup(
  over: {
    accessVerifier?: (jwt: string) => Promise<boolean>;
    insecureDevCookie?: boolean;
    strictIpLimit?: boolean;
  } = {},
) {
  let clock = T0;
  const store = new MemoryAdminStore(() => clock);
  const totpKey = randomBytes(32);
  const secret = randomBytes(20);
  const adminId = store.addAccount({
    email: EMAIL,
    passwordHash: await hasher.hash(PASSWORD),
    role: 'owner',
    totpSecretEnc: null,
    recoveryCodeHashes: [],
    isActivated: true,
    isDisabled: false,
  });
  const acct = store.accounts.get(EMAIL)!;
  acct.totpSecretEnc = sealSecret(totpKey, secret, adminId);
  const recovery = ['ABCD-EFGH-JKMN', 'PQRS-TVWX-YZ23'];
  acct.recoveryCodeHashes = await Promise.all(recovery.map((c) => hashRecoveryCode(hasher, c)));
  const config = {
    origin: ORIGIN,
    sessionSecret: 'admin-segredo-de-teste-com-mais-de-32-caracteres',
    totpKey,
    insecureDevCookie: over.insecureDevCookie ?? false,
    cloudflareAccess: undefined,
  };
  const app = await buildApp({
    config: baseConfig,
    db: fakeDb,
    silent: true,
    now: () => new Date(clock),
    admin: {
      config,
      store,
      hasher,
      ...(over.strictIpLimit ? {} : { loginPerIp: { max: 1000, windowMs: 60_000 } }),
      now: () => clock,
      ...(over.accessVerifier ? { accessVerifier: over.accessVerifier } : {}),
    },
  });
  const code = (offset = 0) => hotp(secret, totpStep(clock) + offset);
  const call = (
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) =>
    app.inject({
      method,
      url: `/admin-api${url}`,
      ...(payload ? { payload } : {}),
      headers: { host: HOST, ...(method === 'POST' ? { origin: ORIGIN } : {}), ...headers },
    });
  const login = (over2: Partial<{ email: string; password: string; code: string }> = {}) =>
    call('POST', '/auth/login', { email: EMAIL, password: PASSWORD, code: code(), ...over2 });
  const cookieOf = (res: Awaited<ReturnType<typeof login>>) => res.cookies[0]!;
  const authed = async () => {
    const res = await login();
    expect(res.statusCode).toBe(200);
    const c = cookieOf(res);
    return {
      cookie: { cookie: `${c.name}=${c.value}` },
      csrf: res.json().csrfToken as string,
      name: c.name,
      value: c.value,
    };
  };
  return {
    app,
    store,
    adminId,
    secret,
    recovery,
    totpKey,
    code,
    call,
    login,
    authed,
    advance: (ms: number) => {
      clock += ms;
    },
    clock: () => clock,
  };
}

describe('plugin admin: desligado e portoes', () => {
  it('sem configuracao admin, /admin-api nao existe', async () => {
    const app = await buildApp({ config: baseConfig, db: fakeDb, silent: true });
    const res = await app.inject({
      method: 'GET',
      url: '/admin-api/health',
      headers: { host: HOST },
    });
    expect(res.statusCode).toBe(404);
  });

  it('health responde com noindex, no-store e cabecalhos de seguranca', async () => {
    const s = await setup();
    const res = await s.call('GET', '/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('404 tambem leva noindex (rota inexistente e outra origem)', async () => {
    const s = await setup();
    const a = await s.call('GET', '/nada');
    expect(a.statusCode).toBe(404);
    expect(a.headers['x-robots-tag']).toBe('noindex, nofollow');
    const other = await s.app.inject({
      method: 'GET',
      url: '/admin-api/health',
      headers: { host: 'app.test' },
    });
    expect(other.statusCode).toBe(404);
    expect(other.json().error.code).toBe('NOT_FOUND');
  });

  it('metodo nao seguro sem Origin ou com Origin alheio: 403 CSRF_REJECTED', async () => {
    const s = await setup();
    const payload = { email: EMAIL, password: PASSWORD, code: s.code() };
    for (const headers of [
      { host: HOST },
      { host: HOST, origin: 'https://evil.test' },
      { host: HOST, origin: 'https://app.test' },
    ]) {
      const res = await s.app.inject({
        method: 'POST',
        url: '/admin-api/auth/login',
        payload,
        headers,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_REJECTED');
    }
  });

  it('so application/json nos metodos nao seguros (text/plain: 415)', async () => {
    const s = await setup();
    const res = await s.app.inject({
      method: 'POST',
      url: '/admin-api/auth/login',
      payload: 'x',
      headers: { host: HOST, origin: ORIGIN, 'content-type': 'text/plain' },
    });
    expect(res.statusCode).toBe(415);
  });

  it('Cloudflare Access configurado: sem JWT ou JWT invalido = 403; valido passa', async () => {
    const s = await setup({ accessVerifier: async (jwt) => jwt === 'jwt-bom' });
    expect((await s.call('GET', '/health')).statusCode).toBe(403);
    expect(
      (await s.call('GET', '/health', undefined, { 'cf-access-jwt-assertion': 'ruim' })).json()
        .error.code,
    ).toBe('ACCESS_DENIED');
    expect(
      (await s.call('GET', '/health', undefined, { 'cf-access-jwt-assertion': 'jwt-bom' }))
        .statusCode,
    ).toBe(200);
  });

  it('login recusa payload acima de 4 KB (bodyLimit proprio)', async () => {
    const s = await setup();
    const res = await s.call('POST', '/auth/login', {
      email: EMAIL,
      password: 'x'.repeat(8000),
      code: '123456',
    });
    expect(res.statusCode).toBe(413);
  });
});

describe('plugin admin: login, cookie e sessao', () => {
  it('login: cookie __Host- HttpOnly Secure SameSite=Strict Path=/ sem Domain; corpo nao traz o token', async () => {
    const s = await setup();
    const res = await s.login();
    expect(res.statusCode).toBe(200);
    const c = res.cookies[0]!;
    expect(c.name).toBe('__Host-cifrai_adm');
    expect(c.httpOnly).toBe(true);
    expect(c.secure).toBe(true);
    expect(c.sameSite).toBe('Strict');
    expect(c.path).toBe('/');
    expect(c.domain).toBeUndefined();
    expect(res.body).not.toContain(c.value);
    expect(res.json().csrfToken).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  });

  it('flag de dev: cookie sem __Host- e sem Secure (so com a flag)', async () => {
    const s = await setup({ insecureDevCookie: true });
    const c = (await s.login()).cookies[0]!;
    expect(c.name).toBe('cifrai_adm_dev');
    expect(c.secure).toBeFalsy();
    expect(c.sameSite).toBe('Strict');
  });

  it('GET /me: dados do admin, csrf e estado do step-up', async () => {
    const s = await setup();
    const a = await s.authed();
    const me = await s.call('GET', '/me', undefined, a.cookie);
    expect(me.statusCode).toBe(200);
    const b = me.json();
    expect(b.admin).toEqual({ id: s.adminId, email: EMAIL, role: 'owner' });
    expect(b.csrfToken).toBe(a.csrf);
    expect(b.stepUp).toEqual({ active: false, until: null });
  });

  it('sem cookie ou com cookie forjado: 401; cookie invalido e limpo', async () => {
    const s = await setup();
    expect((await s.call('GET', '/me')).statusCode).toBe(401);
    const bad = await s.call('GET', '/me', undefined, {
      cookie: `__Host-cifrai_adm=${'a'.repeat(43)}`,
    });
    expect(bad.statusCode).toBe(401);
    expect(bad.headers['set-cookie']).toContain('__Host-cifrai_adm=;');
  });

  it('o cookie do app (__Host-cifrai_sid) nao autentica o admin', async () => {
    const s = await setup();
    const res = await s.call('GET', '/me', undefined, {
      cookie: `__Host-cifrai_sid=${'a'.repeat(43)}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('expiracao ociosa de 15 min (e a atividade renova a janela)', async () => {
    const s = await setup();
    const a = await s.authed();
    s.advance(14 * 60_000);
    expect((await s.call('GET', '/me', undefined, a.cookie)).statusCode).toBe(200);
    s.advance(14 * 60_000); // 28 min no total, mas a ultima atividade foi ha 14
    expect((await s.call('GET', '/me', undefined, a.cookie)).statusCode).toBe(200);
    s.advance(15 * 60_000 + 1);
    const res = await s.call('GET', '/me', undefined, a.cookie);
    expect(res.statusCode).toBe(401);
  });

  it('expiracao absoluta de 8 h mesmo com atividade constante', async () => {
    const s = await setup();
    const a = await s.authed();
    for (let i = 0; i < 34; i += 1) {
      s.advance(14 * 60_000); // sempre dentro da janela ociosa; 7 h 56 ao final
      expect((await s.call('GET', '/me', undefined, a.cookie)).statusCode).toBe(200);
    }
    s.advance(14 * 60_000); // 8 h 10
    expect((await s.call('GET', '/me', undefined, a.cookie)).statusCode).toBe(401);
  });

  it('logout revoga a sessao (204, cookie limpo) e o cookie antigo deixa de valer', async () => {
    const s = await setup();
    const a = await s.authed();
    const out = await s.call('POST', '/auth/logout', undefined, {
      ...a.cookie,
      'x-csrf-token': a.csrf,
    });
    expect(out.statusCode).toBe(204);
    expect((await s.call('GET', '/me', undefined, a.cookie)).statusCode).toBe(401);
    expect(s.store.audit.some((x) => x.action === 'admin.logout')).toBe(true);
  });
});

describe('plugin admin: CSRF', () => {
  it('POST autenticado sem token, com token errado ou de outra sessao: 403 CSRF_REJECTED', async () => {
    const s = await setup();
    const a = await s.authed();
    s.advance(31_000);
    const b = await s.authed();
    expect(a.csrf).not.toBe(b.csrf);
    for (const h of [{}, { 'x-csrf-token': 'errado' }, { 'x-csrf-token': b.csrf }]) {
      const res = await s.call('POST', '/auth/logout', undefined, { ...a.cookie, ...h });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('CSRF_REJECTED');
    }
    expect((await s.call('GET', '/me', undefined, a.cookie)).statusCode).toBe(200);
  });
});

describe('plugin admin: sem enumeracao e lockout', () => {
  it('e-mail inexistente, senha errada, TOTP errado e conta desativada: mesma resposta', async () => {
    const s = await setup();
    s.store.addAccount({
      email: 'off@example.invalid',
      passwordHash: await hasher.hash(PASSWORD),
      role: 'owner',
      totpSecretEnc: Buffer.alloc(40),
      recoveryCodeHashes: [],
      isActivated: true,
      isDisabled: true,
    });
    const bodies = [
      await s.login({ email: 'ninguem@example.invalid' }),
      await s.login({ password: 'senha-errada-qualquer' }),
      await s.login({ code: '000000' }),
      await s.login({ email: 'off@example.invalid' }),
    ];
    for (const r of bodies) {
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual(bodies[0]!.json());
      expect(r.cookies).toHaveLength(0);
    }
    expect(
      s.store.audit.filter((x) => x.action === 'admin.login_failed').map((x) => x.detail),
    ).toEqual(['unknown_admin', 'bad_password', 'bad_totp', 'unknown_admin']);
  });

  it('bloqueio por conta apos 5 falhas, mesmo com credenciais corretas; outra conta nao e afetada', async () => {
    const s = await setup();
    for (let i = 0; i < 5; i += 1)
      expect((await s.login({ password: 'errada-errada-errada' })).statusCode).toBe(401);
    const locked = await s.login();
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error.code).toBe('RATE_LIMITED');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
    expect(s.store.audit.some((x) => x.detail === 'locked')).toBe(true);
    // o mesmo bloqueio vale para e-mail inexistente (sem diferenca observavel)
    for (let i = 0; i < 5; i += 1) await s.login({ email: 'ninguem@example.invalid' });
    expect((await s.login({ email: 'ninguem@example.invalid' })).statusCode).toBe(429);
    // passa a janela de 15 min
    s.advance(15 * 60_000 + 1);
    expect((await s.login()).statusCode).toBe(200);
  });

  it('login bem-sucedido devolve a tentativa: sucessos repetidos nunca bloqueiam', async () => {
    const s = await setup();
    for (let i = 0; i < 8; i += 1) {
      expect((await s.login()).statusCode).toBe(200);
      s.advance(30_000);
    }
    // 4 falhas + 1 sucesso: ainda cabe a 5a falha (o sucesso nao ficou na conta)
    for (let i = 0; i < 4; i += 1) await s.login({ password: 'errada-errada-errada' });
    expect((await s.login()).statusCode).toBe(200);
    expect((await s.login({ password: 'errada-errada-errada' })).statusCode).toBe(401);
    expect((await s.login()).statusCode).toBe(429);
  });

  it('limite de login por IP: 5 por 15 min (rate limit do plugin)', async () => {
    const s = await setup({ strictIpLimit: true });
    const codes: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      codes.push((await s.login({ email: `x${i}@example.invalid` })).statusCode);
    }
    expect(codes.slice(0, 5).every((c) => c === 401)).toBe(true);
    expect(codes.slice(5)).toEqual([429, 429]);
  });
});

describe('plugin admin: TOTP e recovery codes', () => {
  it('replay: o mesmo codigo nao abre uma segunda sessao', async () => {
    const s = await setup();
    const c = s.code();
    expect((await s.login({ code: c })).statusCode).toBe(200);
    expect((await s.login({ code: c })).statusCode).toBe(401);
  });

  it('janela +-1 aceita; +-2 recusa', async () => {
    const s = await setup();
    expect((await s.login({ code: s.code(-2) })).statusCode).toBe(401);
    expect((await s.login({ code: s.code(1) })).statusCode).toBe(200);
  });

  it('recovery code serve uma unica vez (e funciona com outra caixa/separadores)', async () => {
    const s = await setup();
    const first = await s.login({ code: 'abcd efgh jkmn' });
    expect(first.statusCode).toBe(200);
    expect((await s.login({ code: 'ABCD-EFGH-JKMN' })).statusCode).toBe(401);
    expect((await s.login({ code: s.recovery[1]! })).statusCode).toBe(200);
    expect(s.store.accounts.get(EMAIL)!.recoveryCodeHashes).toHaveLength(0);
    expect(s.store.audit.filter((x) => x.action === 'admin.recovery_code_used')).toHaveLength(2);
  });

  it('segredo TOTP adulterado no banco: recusa generica (nao lanca 500)', async () => {
    const s = await setup();
    s.store.accounts.get(EMAIL)!.totpSecretEnc = randomBytes(60);
    expect((await s.login()).statusCode).toBe(401);
  });
});

describe('plugin admin: step-up', () => {
  it('exige TOTP novo, carimba por 5 min e o /me reflete; o do login nao serve (anti-replay)', async () => {
    const s = await setup();
    const loginCode = s.code();
    const login = await s.login({ code: loginCode });
    const c = login.cookies[0]!;
    const h = { cookie: `${c.name}=${c.value}`, 'x-csrf-token': login.json().csrfToken as string };
    const denied = await s.call('POST', '/auth/stepup', { code: loginCode }, h);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('INVALID_CODE');
    s.advance(30_000);
    const ok = await s.call('POST', '/auth/stepup', { code: s.code() }, h);
    expect(ok.statusCode).toBe(200);
    expect(new Date(ok.json().stepUpUntil).getTime()).toBe(s.clock() + 300_000);
    const me = await s.call('GET', '/me', undefined, { cookie: h.cookie });
    expect(me.json().stepUp.active).toBe(true);
    expect(s.store.audit.filter((x) => x.action === 'admin.stepup').map((x) => x.result)).toEqual([
      'denied',
      'ok',
    ]);
  });

  it('formato invalido do codigo: 400; codigo errado e auditado como denied', async () => {
    const s = await setup();
    const a = await s.authed();
    const h = { ...a.cookie, 'x-csrf-token': a.csrf };
    expect((await s.call('POST', '/auth/stepup', { code: 'abc' }, h)).statusCode).toBe(400);
    expect((await s.call('POST', '/auth/stepup', { code: '000000' }, h)).statusCode).toBe(403);
    expect(s.store.audit.some((x) => x.action === 'admin.stepup' && x.result === 'denied')).toBe(
      true,
    );
  });

  it('bloqueia o step-up apos 5 falhas seguidas', async () => {
    const s = await setup();
    const a = await s.authed();
    const h = { ...a.cookie, 'x-csrf-token': a.csrf };
    for (let i = 0; i < 5; i += 1)
      expect((await s.call('POST', '/auth/stepup', { code: '000000' }, h)).statusCode).toBe(403);
    s.advance(30_000);
    expect((await s.call('POST', '/auth/stepup', { code: s.code() }, h)).statusCode).toBe(429);
  });

  it('guard requireStepUp: sem carimbo 403; valido passa; expirado (> 5 min) volta a 403', async () => {
    const s = await setup();
    const service = new AdminAuthService({
      store: s.store,
      hasher,
      sessionSecret: 'x'.repeat(40),
      totpKey: s.totpKey,
      now: s.clock,
    });
    const guard = createRequireStepUp(service);
    const principal = (stepupAt: number | null) =>
      ({
        admin: {
          adminId: s.adminId,
          sessionId: 'sid',
          role: 'owner' as const,
          stepupAt: stepupAt === null ? null : new Date(stepupAt),
          idleExpiresAt: new Date(),
          absoluteExpiresAt: new Date(),
        },
      }) as never;
    await expect(guard(principal(null))).rejects.toMatchObject({
      statusCode: 403,
      code: 'STEP_UP_REQUIRED',
    });
    await expect(guard(principal(s.clock() - 4 * 60_000))).resolves.toBeUndefined();
    await expect(guard(principal(s.clock() - 5 * 60_000 - 1))).rejects.toMatchObject({
      code: 'STEP_UP_REQUIRED',
    });
  });
});

describe('plugin admin: logs', () => {
  it('nao registra senha, codigo, token nem cookie nos logs', async () => {
    const chunks: string[] = [];
    const { Writable } = await import('node:stream');
    const logStream = new Writable({
      write(c, _e, cb) {
        chunks.push(String(c));
        cb();
      },
    });
    const store = new MemoryAdminStore(() => T0);
    const totpKey = randomBytes(32);
    const app = await buildApp({
      config: baseConfig,
      db: fakeDb,
      logStream,
      admin: {
        config: {
          origin: ORIGIN,
          sessionSecret: 'admin-segredo-de-teste-com-mais-de-32-caracteres',
          totpKey,
          insecureDevCookie: false,
          cloudflareAccess: undefined,
        },
        store,
        hasher,
        now: () => T0,
      },
    });
    await app.inject({
      method: 'POST',
      url: '/admin-api/auth/login',
      payload: { email: EMAIL, password: 'SENHA-SECRETA-XYZ', code: '123456' },
      headers: { host: HOST, origin: ORIGIN, cookie: '__Host-cifrai_adm=TOKEN-SECRETO' },
    });
    const logs = chunks.join('');
    expect(logs).toContain('requestId');
    for (const secret of ['SENHA-SECRETA-XYZ', 'TOKEN-SECRETO', EMAIL])
      expect(logs).not.toContain(secret);
  });
});
