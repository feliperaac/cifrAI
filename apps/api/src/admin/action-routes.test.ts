import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import type { PasswordHasher } from '../auth/password.js';
import type { Database } from '../db/postgres.js';
import { MemoryAdminStore } from '../test-support/memory-admin-store.js';
import { sealSecret } from './seal.js';
import { hotp, totpStep } from './totp.js';
import type { UserDetailRow } from './types.js';

const ORIGIN = 'https://admin.test';
const HOST = 'admin.test';
const EMAIL = 'dono@example.invalid';
const PASSWORD = 'senha-do-admin-muito-longa';
const T0 = 1_800_000_000_000;
const USER_ID = '11111111-1111-4111-8111-111111111111';
const REASON = 'Pedido do titular via suporte, protocolo 123';
const KEY = 'chave-de-idempotencia-0001';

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

const user = (): UserDetailRow => ({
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
});

async function setup(role: 'owner' | 'viewer' = 'owner', actionsMax = 1000) {
  let clock = T0;
  const store = new MemoryAdminStore(() => clock);
  const totpKey = randomBytes(32);
  const secret = randomBytes(20);
  const adminId = store.addAccount({
    email: EMAIL,
    passwordHash: await hasher.hash(PASSWORD),
    role,
    totpSecretEnc: null,
    recoveryCodeHashes: [],
    isActivated: true,
    isDisabled: false,
  });
  store.accounts.get(EMAIL)!.totpSecretEnc = sealSecret(totpKey, secret, adminId);
  store.users.push(user());
  store.userSessionsOpen.set(USER_ID, 2);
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
      actionsPerIp: { max: 1000, windowMs: 60_000 },
      limits: {
        loginFailuresPerAccount: { max: 5, windowMs: 900_000 },
        stepUpFailuresPerAdmin: { max: 5, windowMs: 900_000 },
        apiPerSession: { max: 1000, windowMs: 60_000 },
        actionsPerAdmin: { max: actionsMax, windowMs: 60_000 },
      },
      now: () => clock,
    },
  });
  const login = await app.inject({
    method: 'POST',
    url: '/admin-api/auth/login',
    payload: { email: EMAIL, password: PASSWORD, code: hotp(secret, totpStep(clock)) },
    headers: { host: HOST, origin: ORIGIN },
  });
  const c = login.cookies[0]!;
  const csrf = login.json().csrfToken as string;
  const cookie = `${c.name}=${c.value}`;
  const post = (
    url: string,
    payload: object | undefined,
    headers: Record<string, string> = { 'idempotency-key': KEY },
    withCsrf = true,
  ) =>
    app.inject({
      method: 'POST',
      url: `/admin-api${url}`,
      ...(payload ? { payload } : {}),
      headers: {
        host: HOST,
        origin: ORIGIN,
        cookie,
        ...(withCsrf ? { 'x-csrf-token': csrf } : {}),
        ...headers,
      },
    });
  const stepUp = async () => {
    const res = await post('/auth/stepup', { code: hotp(secret, totpStep(clock) + 1) }, {});
    expect(res.statusCode).toBe(200);
  };
  return {
    app,
    store,
    cookieHeader: cookie,
    post,
    stepUp,
    adminId,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const body = { reason: REASON };
const ACTIONS: { name: string; url: string; payload: object }[] = [
  { name: 'reset', url: `/users/${USER_ID}/reset-progress`, payload: body },
  { name: 'disable', url: `/users/${USER_ID}/disable`, payload: body },
  { name: 'enable', url: `/users/${USER_ID}/enable`, payload: body },
  { name: 'revoke', url: `/users/${USER_ID}/revoke-sessions`, payload: body },
  { name: 'deletion', url: `/users/${USER_ID}/deletion`, payload: body },
  { name: 'cancel', url: `/users/${USER_ID}/deletion/cancel`, payload: body },
  { name: 'undo', url: '/progress-resets/1/undo', payload: body },
];

describe('admin: acoes destrutivas (store em memoria)', () => {
  it('sem sessao: 401; sem CSRF: 403; sem step-up: 403 STEP_UP_REQUIRED em todas', async () => {
    const s = await setup();
    for (const a of ACTIONS) {
      const anon = await s.app.inject({
        method: 'POST',
        url: `/admin-api${a.url}`,
        payload: a.payload,
        headers: { host: HOST, origin: ORIGIN, 'idempotency-key': KEY },
      });
      expect(anon.statusCode, a.name).toBe(401);
      expect((await s.post(a.url, a.payload, { 'idempotency-key': KEY }, false)).statusCode).toBe(
        403,
      );
      const res = await s.post(a.url, a.payload);
      expect(res.statusCode, a.name).toBe(403);
      expect(res.json().error.code).toBe('STEP_UP_REQUIRED');
    }
    expect(s.store.audit.some((e) => e.action.startsWith('admin.') && e.result === 'ok')).toBe(
      true, // so o login
    );
    expect(s.store.users[0]!.status).toBe('active');
  });

  it('exige Idempotency-Key valida e motivo de 10 a 500 caracteres', async () => {
    const s = await setup();
    await s.stepUp();
    const url = `/users/${USER_ID}/disable`;
    for (const h of [
      {},
      { 'idempotency-key': 'curta' },
      { 'idempotency-key': 'chave com espaco!!' },
    ]) {
      const res = await s.post(url, body, h);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    }
    for (const p of [
      undefined,
      {},
      { reason: 'curto' },
      { reason: '          ' },
      { reason: 'x'.repeat(501) },
      { reason: REASON, extra: 1 },
      { reason: `${REASON}\u0000` },
    ]) {
      const res = await s.post(url, p);
      expect(res.statusCode, JSON.stringify(p)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect((await s.post(`/users/nao-e-uuid/disable`, body)).statusCode).toBe(400);
    expect((await s.post('/progress-resets/abc/undo', body)).statusCode).toBe(400);
    expect(s.store.users[0]!.status).toBe('active');
  });

  it('desativar, reativar, revogar sessoes: efeito, auditoria e recusa de repeticao de estado', async () => {
    const s = await setup();
    await s.stepUp();
    const dis = await s.post(`/users/${USER_ID}/disable`, body);
    expect(dis.statusCode).toBe(200);
    expect(dis.json()).toEqual({ ok: true, revoked: 2 });
    expect(s.store.users[0]!.status).toBe('disabled');
    // chave nova, mesmo estado: recusa de dominio 409 (e auditada como denied)
    const again = await s.post(`/users/${USER_ID}/disable`, body, {
      'idempotency-key': 'outra-chave-0002',
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('ALREADY_DISABLED');
    expect(s.store.audit.at(-1)).toMatchObject({ action: 'admin.disable_user', result: 'denied' });
    const en = await s.post(`/users/${USER_ID}/enable`, body, {
      'idempotency-key': 'chave-enable-0003',
    });
    expect(en.statusCode).toBe(200);
    expect(s.store.users[0]!.status).toBe('active');
    const notDis = await s.post(`/users/${USER_ID}/enable`, body, {
      'idempotency-key': 'chave-enable-0004',
    });
    expect(notDis.json().error.code).toBe('NOT_DISABLED');
    const rev = await s.post(`/users/${USER_ID}/revoke-sessions`, body, {
      'idempotency-key': 'chave-revoke-0005',
    });
    expect(rev.json()).toEqual({ ok: true, revoked: 0 });
  });

  it('usuario inexistente: 404 NOT_FOUND', async () => {
    const s = await setup();
    await s.stepUp();
    const res = await s.post('/users/22222222-2222-4222-8222-222222222222/disable', body);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('reset de progresso e desfazer; desfazer duas vezes = 409 ALREADY_UNDONE', async () => {
    const s = await setup();
    await s.stepUp();
    const r = await s.post(`/users/${USER_ID}/reset-progress`, body);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, resetId: 1, xpBefore: 120, progressEpoch: 1 });
    expect(s.store.users[0]!.xpTotal).toBe(0);
    const u = await s.post('/progress-resets/1/undo', body, {
      'idempotency-key': 'chave-undo-0002',
    });
    expect(u.statusCode).toBe(200);
    expect(u.json()).toMatchObject({ ok: true, rebuildPending: true, progressEpoch: 2 });
    expect(s.store.users[0]!.xpTotal).toBe(120);
    const u2 = await s.post('/progress-resets/1/undo', body, {
      'idempotency-key': 'chave-undo-0003',
    });
    expect(u2.json().error.code).toBe('ALREADY_UNDONE');
    const none = await s.post('/progress-resets/99/undo', body, {
      'idempotency-key': 'chave-undo-0004',
    });
    expect(none.statusCode).toBe(404);
  });

  it('desfazer fora dos 30 dias: 409 UNDO_WINDOW_EXPIRED', async () => {
    const s = await setup();
    await s.stepUp();
    await s.post(`/users/${USER_ID}/reset-progress`, body);
    s.store.resets[0]!.resetAt -= 31 * 86_400_000;
    const u = await s.post('/progress-resets/1/undo', body, {
      'idempotency-key': 'chave-undo-0002',
    });
    expect(u.statusCode).toBe(409);
    expect(u.json().error.code).toBe('UNDO_WINDOW_EXPIRED');
  });

  it('exclusao: janela de 7 dias, imediata, repeticao recusada e cancelamento', async () => {
    const s = await setup();
    await s.stepUp();
    const d = await s.post(`/users/${USER_ID}/deletion`, body);
    expect(d.statusCode).toBe(200);
    expect(d.json().scheduledFor).toBe(new Date(T0 + 7 * 86_400_000).toISOString());
    expect(s.store.users[0]!.status).toBe('pending_deletion');
    const dup = await s.post(`/users/${USER_ID}/deletion`, body, {
      'idempotency-key': 'chave-del-00002',
    });
    expect(dup.json().error.code).toBe('ALREADY_SCHEDULED');
    const enable = await s.post(`/users/${USER_ID}/enable`, body, {
      'idempotency-key': 'chave-enable-0003',
    });
    expect(enable.json().error.code).toBe('PENDING_DELETION');
    const c = await s.post(`/users/${USER_ID}/deletion/cancel`, body, {
      'idempotency-key': 'chave-cancel-004',
    });
    expect(c.statusCode).toBe(200);
    expect(s.store.users[0]!.status).toBe('active');
    const noC = await s.post(`/users/${USER_ID}/deletion/cancel`, body, {
      'idempotency-key': 'chave-cancel-005',
    });
    expect(noC.json().error.code).toBe('NOT_SCHEDULED');
    const imm = await s.post(
      `/users/${USER_ID}/deletion`,
      { ...body, immediate: true },
      { 'idempotency-key': 'chave-imm-000006' },
    );
    expect(imm.json().scheduledFor).toBe(new Date(T0).toISOString());
    expect(
      (
        await s.post(
          `/users/${USER_ID}/deletion`,
          { ...body, immediate: 'sim' },
          { 'idempotency-key': 'chave-imm-000007' },
        )
      ).statusCode,
    ).toBe(400);
  });

  it('idempotencia: mesma chave + corpo = mesma resposta sem repetir; corpo ou rota diferente = 409', async () => {
    const s = await setup();
    await s.stepUp();
    const first = await s.post(`/users/${USER_ID}/reset-progress`, body);
    const second = await s.post(`/users/${USER_ID}/reset-progress`, body);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(s.store.resets).toHaveLength(1);
    expect(s.store.users[0]!.progressEpoch).toBe(1);
    expect(
      s.store.audit.filter((e) => e.action === 'admin.reset_progress' && e.result === 'ok'),
    ).toHaveLength(1);
    const diffBody = await s.post(`/users/${USER_ID}/reset-progress`, {
      reason: `${REASON} outro`,
    });
    expect(diffBody.statusCode).toBe(409);
    expect(diffBody.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const diffRoute = await s.post(`/users/${USER_ID}/disable`, body);
    expect(diffRoute.statusCode).toBe(409);
    expect(s.store.resets).toHaveLength(1);
  });

  it('concorrencia com a mesma chave executa o efeito uma vez', async () => {
    const s = await setup();
    await s.stepUp();
    const rs = await Promise.all([
      s.post(`/users/${USER_ID}/reset-progress`, body),
      s.post(`/users/${USER_ID}/reset-progress`, body),
      s.post(`/users/${USER_ID}/reset-progress`, body),
    ]);
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(s.store.resets).toHaveLength(1);
  });

  it('recusa nao fica guardada: apos recusa a mesma chave pode tentar de novo', async () => {
    const s = await setup();
    await s.stepUp();
    const miss = await s.post('/progress-resets/1/undo', body);
    expect(miss.statusCode).toBe(404);
    await s.post(`/users/${USER_ID}/reset-progress`, body, {
      'idempotency-key': 'chave-reset-0002',
    });
    const ok = await s.post('/progress-resets/1/undo', body);
    expect(ok.statusCode).toBe(200);
  });

  it('viewer com step-up: 403 FORBIDDEN do banco, auditado como denied, sem efeito', async () => {
    const s = await setup('viewer');
    await s.stepUp();
    for (const a of ACTIONS) {
      const res = await s.post(a.url, a.payload, { 'idempotency-key': `chave-${a.name}-0001` });
      expect(res.statusCode, a.name).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
    expect(s.store.users[0]!.status).toBe('active');
    expect(s.store.audit.filter((e) => e.detail === 'FORBIDDEN')).toHaveLength(ACTIONS.length);
  });

  it('step-up expirado (>5 min): 403 STEP_UP_REQUIRED sem efeito', async () => {
    const s = await setup();
    await s.stepUp();
    s.advance(5 * 60_000 + 1_000);
    const res = await s.post(`/users/${USER_ID}/disable`, body);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('STEP_UP_REQUIRED');
    expect(s.store.users[0]!.status).toBe('active');
  });

  it('limite por administrador: excedido = 429 com Retry-After', async () => {
    const s = await setup('owner', 8);
    await s.stepUp();
    let last = 200;
    for (let i = 0; i < 9; i += 1) {
      const res = await s.post(`/users/${USER_ID}/revoke-sessions`, body, {
        'idempotency-key': `chave-rate-${String(i).padStart(4, '0')}`,
      });
      last = res.statusCode;
      if (last === 429) expect(res.headers['retry-after']).toBeDefined();
    }
    expect(last).toBe(429);
  });

  it('resposta e erros nao vazam o motivo digitado', async () => {
    const s = await setup();
    await s.stepUp();
    const res = await s.post(`/users/${USER_ID}/disable`, { reason: 'Segredo-do-caso-XYZ-123' });
    await s
      .post(
        `/users/${USER_ID}/disable`,
        { reason: 'Segredo-do-caso-XYZ-123' },
        { 'idempotency-key': 'outra-chave-0002' },
      )
      .then((r) => {
        expect(r.body).not.toContain('XYZ');
      });
    expect(res.body).not.toContain('XYZ');
  });
});

describe('admin: GET /audit e /metrics/daily (store em memoria)', () => {
  it('audit: 401 sem sessao; 200 com paginacao por cursor opaco; viewer le', async () => {
    const s = await setup('viewer');
    const get = (qs = '', cookie = true) =>
      s.app.inject({
        method: 'GET',
        url: `/admin-api/audit${qs}`,
        headers: { host: HOST, ...(cookie ? { cookie: cookieOf(s) } : {}) },
      });
    expect((await get('', false)).statusCode).toBe(401);
    await get();
    await get();
    const p1 = await get('?limit=1');
    expect(p1.statusCode).toBe(200);
    expect(p1.json().items).toHaveLength(1);
    expect(p1.json().nextCursor).toEqual(expect.any(String));
    const p2 = await get(`?limit=1&cursor=${p1.json().nextCursor}`);
    expect(p2.statusCode).toBe(200);
    expect(p2.json().items[0].chainSeq).toBeLessThan(p1.json().items[0].chainSeq);
    expect(JSON.stringify(p1.json())).not.toMatch(/row_hash|prev_hash|pii_|digest|salt/i);
  });

  it('audit: valida query (limite, filtro, cursor adulterado) e mapeia a recusa do banco', async () => {
    const s = await setup();
    const get = (qs: string) =>
      s.app.inject({
        method: 'GET',
        url: `/admin-api/audit${qs}`,
        headers: { host: HOST, cookie: cookieOf(s) },
      });
    for (const qs of [
      '?limit=0',
      '?limit=101',
      '?result=x',
      '?target=1',
      '?action=A%20B',
      '?foo=1',
    ]) {
      expect((await get(qs)).statusCode, qs).toBe(400);
    }
    const bad = await get('?cursor=AAAA');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('INVALID_CURSOR');
    expect((await get('?result=denied&action=admin.read')).statusCode).toBe(200);
  });
});

function cookieOf(s: { post: (...a: never[]) => unknown } & { cookie?: string }): string {
  return (s as unknown as { cookieHeader: string }).cookieHeader;
}
