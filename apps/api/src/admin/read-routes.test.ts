import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import type { PasswordHasher } from '../auth/password.js';
import type { Database } from '../db/postgres.js';
import { MemoryAdminStore } from '../test-support/memory-admin-store.js';
import { maskEmail, truncateReason } from './read-routes.js';
import { sealSecret } from './seal.js';
import { hotp, totpStep } from './totp.js';
import type { UserDetailRow } from './types.js';

const ORIGIN = 'https://admin.test';
const HOST = 'admin.test';
const EMAIL = 'dono@example.invalid';
const PASSWORD = 'senha-do-admin-muito-longa';
const T0 = 1_800_000_000_000;
const USER_ID = '11111111-1111-4111-8111-111111111111';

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

const user = (over: Partial<UserDetailRow> = {}): UserDetailRow => ({
  id: USER_ID,
  email: 'maria.souza@example.invalid',
  displayName: 'Maria',
  status: 'active',
  hasPassword: true,
  hasGoogle: false,
  ageBand: '18+',
  guardianConsentAt: null,
  timezone: 'America/Rio_Branco',
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
  disabledAt: null,
  deletionScheduledFor: null,
  xpTotal: 120,
  streakCurrent: 3,
  streakBest: 5,
  progressEpoch: 0,
  lastActivityDate: '2026-12-11',
  ...over,
});

async function setup() {
  const clock = T0;
  const store = new MemoryAdminStore(() => clock);
  const totpKey = randomBytes(32);
  const secret = randomBytes(20);
  const adminId = store.addAccount({
    email: EMAIL,
    passwordHash: await hasher.hash(PASSWORD),
    role: 'viewer',
    totpSecretEnc: null,
    recoveryCodeHashes: [],
    isActivated: true,
    isDisabled: false,
  });
  store.accounts.get(EMAIL)!.totpSecretEnc = sealSecret(totpKey, secret, adminId);
  store.users.push(user());
  store.metrics.push(
    { day: '2026-12-10', signups: 1, activeUsers: 2, xp: 30, lessonsCompleted: 3 },
    { day: '2026-12-11', signups: 0, activeUsers: 1, xp: 10, lessonsCompleted: 1 },
  );
  const app = await buildApp({
    config: {
      logLevel: 'info',
      readyTimeoutMs: 200,
      sessionSecret: 'segredo-de-teste-com-mais-de-32-caracteres',
      trustProxy: false,
      allowedOrigins: [],
    },
    db: fakeDb,
    silent: true,
    now: () => new Date(clock),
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
      loginPerIp: { max: 1000, windowMs: 60_000 },
      now: () => clock,
    },
  });
  const get = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: 'GET', url: `/admin-api${url}`, headers: { host: HOST, ...headers } });
  const login = await app.inject({
    method: 'POST',
    url: '/admin-api/auth/login',
    payload: { email: EMAIL, password: PASSWORD, code: hotp(secret, totpStep(clock)) },
    headers: { host: HOST, origin: ORIGIN },
  });
  const c = login.cookies[0]!;
  return { app, store, get, cookie: { cookie: `${c.name}=${c.value}` } };
}

describe('maskEmail', () => {
  it('mantem a 1a letra e o dominio', () => {
    expect(maskEmail('joao.silva@dominio.com')).toBe('j***@dominio.com');
    expect(maskEmail('a@b.co')).toBe('a***@b.co');
    expect(maskEmail('sem-arroba')).toBe('***');
  });
});

describe('B3: /audit para viewer', () => {
  it('trunca o motivo', () => {
    expect(truncateReason(null)).toBeNull();
    expect(truncateReason('curto')).toBe('curto');
    expect(truncateReason('chamado 4711: pedido de Fulano de Tal')).toBe('chamado 4711: pedido...');
  });

  it('mascara o e-mail do admin e trunca reason; sessao viewer', async () => {
    const s = await setup();
    const orig = s.store.auditList.bind(s.store);
    s.store.auditList = async (a, f) => {
      const r = await orig(a, f);
      if (!r.ok) return r;
      return {
        ...r,
        items: r.items.map((i) => ({
          ...i,
          adminEmail: 'dono@example.invalid',
          reason: 'chamado 4711: pedido de Fulano de Tal',
        })),
      };
    };
    const res = await s.get('/audit?limit=5', s.cookie);
    expect(res.statusCode).toBe(200);
    const item = res.json().items[0];
    expect(item.adminEmail).toBe('d***@example.invalid');
    expect(item.reason).toBe('chamado 4711: pedido...');
    expect(res.body).not.toContain('Fulano');
  });
});

describe('admin: leituras (store em memoria)', () => {
  it('sem sessao: 401 em todas as rotas de leitura', async () => {
    const s = await setup();
    for (const url of [
      '/users',
      `/users/${USER_ID}`,
      `/users/${USER_ID}/auth-events`,
      `/users/${USER_ID}/sync-batches`,
      `/users/${USER_ID}/sessions`,
      `/users/${USER_ID}/progress-resets`,
      '/metrics/daily',
    ]) {
      expect((await s.get(url)).statusCode, url).toBe(401);
    }
  });

  it('lista mascara o e-mail e nao traz nome nem campos sensiveis', async () => {
    const s = await setup();
    const res = await s.get('/users?limit=10', s.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().items[0]).toMatchObject({ id: USER_ID, emailMasked: 'm***@example.invalid' });
    const raw = res.body.toLowerCase();
    expect(raw).not.toContain('maria');
    for (const k of ['displayname', 'password_hash', 'totp', 'token', 'birth']) {
      expect(raw).not.toContain(k);
    }
  });

  it('valida a query: limite, status, chave desconhecida, repeticao, cursor e NUL', async () => {
    const s = await setup();
    for (const qs of [
      'limit=101',
      'limit=0',
      'limit=abc',
      'status=hacker',
      'foo=1',
      'q=a&q=b',
      'q=a%00b',
      'createdFrom=ontem',
      'cursor=%24%25%5E',
    ]) {
      const res = await s.get(`/users?${qs}`, s.cookie);
      expect(res.statusCode, qs).toBe(400);
    }
  });

  it('detalhe devolve o e-mail completo e audita; inexistente e 404 sem auditoria', async () => {
    const s = await setup();
    const res = await s.get(`/users/${USER_ID}`, s.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ email: 'maria.souza@example.invalid', xpTotal: 120 });
    expect(s.store.audit.filter((a) => a.action === 'admin.read')).toHaveLength(1);
    const miss = await s.get('/users/22222222-2222-4222-8222-222222222222', s.cookie);
    expect(miss.statusCode).toBe(404);
    expect(s.store.audit.filter((a) => a.action === 'admin.read')).toHaveLength(1);
    expect((await s.get('/users/nao-e-uuid', s.cookie)).statusCode).toBe(400);
  });

  it('logs do usuario: 200 com auditoria por escopo', async () => {
    const s = await setup();
    for (const p of ['auth-events', 'sync-batches', 'sessions', 'progress-resets']) {
      const res = await s.get(`/users/${USER_ID}/${p}?limit=5`, s.cookie);
      expect(res.statusCode, p).toBe(200);
      expect(res.json()).toEqual({ items: [], nextCursor: null });
    }
    expect(s.store.audit.filter((a) => a.action === 'admin.read').map((a) => a.detail)).toEqual([
      'auth_events',
      'sync_batches',
      'sessions',
      'progress_resets',
    ]);
  });

  it('metricas: intervalo valido, padrao, invertido, acima de 366 dias e data impossivel', async () => {
    const s = await setup();
    const ok = await s.get('/metrics/daily?from=2026-12-10&to=2026-12-11', s.cookie);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().days).toEqual([
      { day: '2026-12-10', signups: 1, activeUsers: 2, xp: 30, lessonsCompleted: 3 },
      { day: '2026-12-11', signups: 0, activeUsers: 1, xp: 10, lessonsCompleted: 1 },
    ]);
    expect((await s.get('/metrics/daily', s.cookie)).statusCode).toBe(200);
    expect((await s.get('/metrics/daily?from=2026-12-11&to=2026-12-10', s.cookie)).statusCode).toBe(
      400,
    );
    expect((await s.get('/metrics/daily?from=2025-01-01&to=2026-12-10', s.cookie)).statusCode).toBe(
      400,
    );
    expect((await s.get('/metrics/daily?from=2026-02-30', s.cookie)).statusCode).toBe(400);
  });
});
