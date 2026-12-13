// F1-26.4: user_auth_events, sync_batches e contas bloqueadas pelas rotas HTTP (stores em memoria).
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { createSafeActivityLog } from '../activity/safe.js';
import { buildApp } from '../app.js';
import { createArgon2Hasher } from '../auth/password.js';
import { AuthService } from '../auth/service.js';
import type { Database } from '../db/postgres.js';
import { LOOSE_LIMITS, PASSWORD, collectingStream } from '../test-support/auth-http-suite.js';
import { createMemoryActivityLog } from '../test-support/memory-activity-log.js';
import { createMemoryAuthStore } from '../test-support/memory-auth-store.js';
import { createMemoryProgressStore } from '../test-support/memory-progress-store.js';
import type { AuthLimits } from './auth.js';

const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const HOST = 'app.test';
const SAME_ORIGIN = { host: HOST, origin: `https://${HOST}`, 'user-agent': 'teste-http/2.0' };
const unused = async (): Promise<never> => {
  throw new Error('sem banco');
};
const db: Database = {
  ping: async () => {},
  withConnection: unused,
  withTransaction: unused,
  close: async () => {},
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

async function setup(limits: AuthLimits = LOOSE_LIMITS) {
  const log = collectingStream();
  const mem = createMemoryAuthStore();
  const activity = createMemoryActivityLog();
  // Mesma ligacao do app.ts (fail-open), com o aviso coletado para o teste conferir.
  const authWarnings: string[] = [];
  const safeAuthActivity = createSafeActivityLog(activity.log, {
    warn: (obj, msg) => authWarnings.push(JSON.stringify({ ...obj, msg })),
  });
  const app = await buildApp({
    config: {
      logLevel: 'info',
      readyTimeoutMs: 200,
      sessionSecret: SECRET,
      trustProxy: false,
      allowedOrigins: [],
    },
    db,
    progressStore: createMemoryProgressStore().store,
    activityLog: activity.log,
    authService: new AuthService({
      store: mem.store,
      hasher: createArgon2Hasher(),
      sessionSecret: SECRET,
      activity: safeAuthActivity,
    }),
    authLimits: limits,
    logStream: log.stream,
  });
  apps.push(app);
  const post = (url: string, payload: object, headers: Record<string, string> = SAME_ORIGIN) =>
    app.inject({ method: 'POST', url, payload, headers, remoteAddress: '203.0.113.9' });
  const register = async (email: string, delivery: 'cookie' | 'token' = 'cookie') => {
    const res = await post('/v1/auth/register', {
      email,
      password: PASSWORD,
      birthDate: '1990-01-15',
      delivery,
    });
    expect(res.statusCode).toBe(201);
    return {
      id: res.json().user.id as string,
      bearer: { authorization: `Bearer ${res.json().sessionToken as string}` },
      cookie: res.cookies.find((c) => c.name === '__Host-cifrai_sid')?.value,
    };
  };
  return { app, post, register, logs: log.text, authWarnings, ...mem, ...activity };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

const loginBody = (email: string, password = PASSWORD) => ({ email, password });
const goalEvent = (deviceId: string, seq: number, id = randomUUID()) => ({
  eventId: id,
  type: 'daily_goal.set',
  schemaVersion: 1,
  payload: { goalXp: 30 },
  contentVersion: 'dev',
  deviceId,
  clientSeq: seq,
  clientTs: new Date().toISOString(),
  clientTz: 'America/Rio_Branco',
});
const syncBody = (deviceId: string, events: object[]) => ({
  deviceId,
  sentAt: new Date().toISOString(),
  events,
});

describe('user_auth_events pelas rotas', () => {
  it('cadastro, login, falha e logout gravam o evento com IP e UA, sem e-mail nem senha', async () => {
    const s = await setup();
    const email = 'f1-26-4-a@example.invalid';
    const u = await s.register(email, 'token');
    await s.post('/v1/auth/login', loginBody(email));
    await s.post('/v1/auth/login', loginBody(email, 'senha-errada-123'));
    await s.post('/v1/auth/login', loginBody('ninguem@example.invalid'));
    await s.app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { ...SAME_ORIGIN, authorization: u.bearer.authorization },
    });
    expect(s.authEvents.map((e) => [e.type, e.reason ?? null, e.userId])).toEqual([
      ['register', null, u.id],
      ['login_ok', null, u.id],
      ['login_failed', 'bad_password', u.id],
      ['login_failed', 'unknown_email', null],
      ['logout', null, u.id],
    ]);
    expect(s.authEvents[0]).toMatchObject({ ip: '203.0.113.9', userAgent: 'teste-http/2.0' });
    const dump = JSON.stringify(s.authEvents);
    expect(dump).not.toContain('example.invalid');
    expect(dump).not.toContain(PASSWORD);
    expect(dump).not.toContain('senha-errada');
  });

  it('limite de falhas por e-mail grava login_failed/rate_limited sem conta', async () => {
    const limits: AuthLimits = {
      ...LOOSE_LIMITS,
      loginFailuresPerEmail: { max: 1, windowMs: 60_000 },
    };
    const s = await setup(limits);
    const email = 'f1-26-4-b@example.invalid';
    await s.register(email);
    s.authEvents.length = 0;
    await s.post('/v1/auth/login', loginBody(email, 'senha-errada-123'));
    const blocked = await s.post('/v1/auth/login', loginBody(email, 'senha-errada-123'));
    expect(blocked.statusCode).toBe(429);
    expect(s.authEvents.map((e) => [e.reason, e.userId])).toEqual([
      ['bad_password', expect.any(String)],
      ['rate_limited', null],
    ]);
  });

  it('falha ao gravar o evento NAO derruba cadastro, login nem logout (fail-open) e vira aviso no log', async () => {
    const s = await setup();
    s.state.failWith = new Error('falha simulada do banco');
    const email = 'f1-26-4-c@example.invalid';
    const u = await s.register(email, 'token');
    const login = await s.post('/v1/auth/login', loginBody(email));
    expect(login.statusCode).toBe(200);
    const bad = await s.post('/v1/auth/login', loginBody(email, 'senha-errada-123'));
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe('INVALID_CREDENTIALS');
    const out = await s.app.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { ...SAME_ORIGIN, authorization: u.bearer.authorization },
    });
    expect(out.statusCode).toBe(204);
    expect(s.authEvents).toEqual([]);
    expect(s.authWarnings).toHaveLength(4);
    // O aviso nao carrega IP, user-agent nem e-mail do usuario.
    for (const line of s.authWarnings) {
      expect(line).toContain('activity.auth_event.failed');
      expect(line).not.toContain('teste-http');
      expect(line).not.toContain('203.0.113.9');
      expect(line).not.toContain(email);
    }
  });
});

describe('conta desativada e em exclusao (login, me, guard)', () => {
  const block = (s: Ctx, id: string, kind: 'disabled' | 'pending') => {
    const u = s.users.get(id)!;
    u.disabledAt = new Date();
    if (kind === 'pending') u.deletionScheduledFor = new Date(Date.now() + 7 * 86_400_000);
  };

  it.each([
    ['disabled', 'ACCOUNT_DISABLED'],
    ['pending', 'ACCOUNT_PENDING_DELETION'],
  ] as const)(
    '%s: login com senha certa da 403 %s no formato unico, sem cookie',
    async (kind, code) => {
      const s = await setup();
      const email = 'f1-26-4-d@example.invalid';
      const u = await s.register(email);
      block(s, u.id, kind);
      const res = await s.post('/v1/auth/login', loginBody(email));
      expect(res.statusCode).toBe(403);
      expect(Object.keys(res.json())).toEqual(['error']);
      expect(res.json().error).toMatchObject({ code });
      expect(typeof res.json().error.message).toBe('string');
      expect(res.cookies.find((c) => c.name === '__Host-cifrai_sid')?.value ?? '').toBe('');
    },
  );

  it('login com senha ERRADA de conta bloqueada responde igual a uma conta normal', async () => {
    const s = await setup();
    const normalEmail = 'f1-26-4-e1@example.invalid';
    const blockedEmail = 'f1-26-4-e2@example.invalid';
    await s.register(normalEmail);
    block(s, (await s.register(blockedEmail)).id, 'pending');
    const a = await s.post('/v1/auth/login', loginBody(normalEmail, 'senha-errada-123'));
    const b = await s.post('/v1/auth/login', loginBody(blockedEmail, 'senha-errada-123'));
    expect(b.statusCode).toBe(a.statusCode);
    expect(b.json()).toEqual(a.json());
  });

  it.each([
    ['disabled', 'ACCOUNT_DISABLED'],
    ['pending', 'ACCOUNT_PENDING_DELETION'],
  ] as const)(
    '%s: me e o guard das rotas protegidas dao 403 %s e limpam o cookie',
    async (kind, code) => {
      const s = await setup();
      const u = await s.register(`f1-26-4-f-${kind}@example.invalid`);
      const cookies = { [`__Host-cifrai_sid`]: u.cookie! };
      const headers = { host: HOST };
      const me = await s.app.inject({ method: 'GET', url: '/v1/auth/me', headers, cookies });
      expect(me.statusCode).toBe(200);
      block(s, u.id, kind);

      const blockedMe = await s.app.inject({ method: 'GET', url: '/v1/auth/me', headers, cookies });
      expect(blockedMe.statusCode).toBe(403);
      expect(blockedMe.json().error.code).toBe(code);
      expect(blockedMe.cookies.find((c) => c.name === '__Host-cifrai_sid')?.value).toBe('');

      const progress = await s.app.inject({ method: 'GET', url: '/v1/progress', headers, cookies });
      expect(progress.statusCode).toBe(403);
      expect(progress.json().error.code).toBe(code);

      const sync = await s.app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: { ...SAME_ORIGIN, authorization: `Bearer ${u.cookie!}` },
        payload: syncBody(randomUUID(), [goalEvent(randomUUID(), 1)]),
      });
      expect(sync.statusCode).toBe(403);
      expect(sync.json().error.code).toBe(code);
      expect(s.syncBatches).toEqual([]);
    },
  );

  it('usuario normal segue intacto em login, me, progresso e sync', async () => {
    const s = await setup();
    const email = 'f1-26-4-g@example.invalid';
    await s.register(email);
    const login = await s.post('/v1/auth/login', loginBody(email, PASSWORD));
    expect(login.statusCode).toBe(200);
    const cookies = {
      '__Host-cifrai_sid': login.cookies.find((c) => c.name === '__Host-cifrai_sid')!.value,
    };
    expect(
      (await s.app.inject({ method: 'GET', url: '/v1/auth/me', headers: { host: HOST }, cookies }))
        .statusCode,
    ).toBe(200);
    expect(
      (await s.app.inject({ method: 'GET', url: '/v1/progress', headers: { host: HOST }, cookies }))
        .statusCode,
    ).toBe(200);
  });
});

describe('sync_batches pelas rotas', () => {
  it('grava uma linha por sync com contagens e codigos, sem payload nem ids de evento', async () => {
    const s = await setup();
    const u = await s.register('f1-26-4-h@example.invalid', 'token');
    const deviceId = randomUUID();
    const good = goalEvent(deviceId, 1);
    const unknownType = { ...goalEvent(deviceId, 2), type: 'tipo.inexistente' };
    const sync = (events: object[]) =>
      s.app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: { ...SAME_ORIGIN, ...u.bearer },
        payload: syncBody(deviceId, events),
        remoteAddress: '203.0.113.9',
      });

    expect((await sync([good, unknownType])).statusCode).toBe(200);
    expect((await sync([good])).statusCode).toBe(200);

    expect(s.syncBatches).toHaveLength(2);
    expect(s.syncBatches[0]).toEqual({
      durationMs: expect.any(Number),
      progressEpoch: 0,
      userId: u.id,
      deviceId,
      accepted: 1,
      duplicate: 0,
      rejected: 1,
      rejectCodes: { UNSUPPORTED_EVENT_TYPE: 1 },
      ip: '203.0.113.9',
      userAgent: 'teste-http/2.0',
    });
    expect(s.syncBatches[1]).toMatchObject({
      accepted: 0,
      duplicate: 1,
      rejected: 0,
      rejectCodes: {},
    });
    const dump = JSON.stringify(s.syncBatches);
    expect(dump).not.toContain(good.eventId);
    expect(dump).not.toContain('goalXp');
  });

  it('lote recusado inteiro (validacao) nao grava; falha ao gravar nao derruba o sync', async () => {
    const s = await setup();
    const u = await s.register('f1-26-4-i@example.invalid', 'token');
    const deviceId = randomUUID();
    const invalid = await s.app.inject({
      method: 'POST',
      url: '/v1/sync',
      headers: { ...SAME_ORIGIN, ...u.bearer },
      payload: { deviceId, sentAt: 'ontem', events: [] },
    });
    expect(invalid.statusCode).toBe(400);
    expect(s.syncBatches).toEqual([]);

    s.state.failWith = new Error('falha simulada do banco');
    const ok = await s.app.inject({
      method: 'POST',
      url: '/v1/sync',
      headers: { ...SAME_ORIGIN, ...u.bearer },
      payload: syncBody(deviceId, [goalEvent(deviceId, 1)]),
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().results[0].status).toBe('accepted');
    expect(s.logs()).toContain('activity.sync_batch.failed');
  });
});
