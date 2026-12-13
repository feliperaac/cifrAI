// F1-26.6d contra o PostgreSQL real: acoes administrativas destrutivas (funcoes bo_* de V016 pelo papel cifrai_backoffice),
// GET /admin-api/audit (bo_audit_list) e /metrics/daily (bo_metrics_daily). Roda so com RUN_DB_TESTS=1 E PG_MIG_PASSWORD e
// PG_BACKOFFICE_PASSWORD (Postgres efemero de `pnpm validate --db`). Dados: so f1-26-6d-*@example.invalid, removidos no fim
// (admin_audit_log e imutavel e fica: so em banco efemero).
import { randomBytes, randomUUID } from 'node:crypto';
import type { AuthUser, SyncRequest } from '@cifrai/shared';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hotp, totpStep } from '../admin/totp.js';
import { InvalidRangeError } from '../admin/types.js';
import { buildApp } from '../app.js';
import { createArgon2Hasher } from '../auth/password.js';
import { runBootstrap, type BootstrapIo } from '../cli/bootstrap.js';
import { loadConfig } from '../config.js';
import { createPostgresDatabase, type Database } from '../db/postgres.js';
import { ProgressService } from '../progress/service.js';
import { createPostgresAdminStore } from '../repositories/admin-repository.js';
import { createPostgresProgressStore } from '../repositories/progress-repository.js';
import { ADULT_BIRTH_DATE, LOOSE_LIMITS } from '../test-support/auth-http-suite.js';
import { testCatalog } from '../test-support/test-catalog.js';

const enabled =
  process.env.RUN_DB_TESTS === '1' &&
  Boolean(process.env.PG_MIG_PASSWORD) &&
  Boolean(process.env.PG_BACKOFFICE_PASSWORD) &&
  Boolean(process.env.PG_BACKOFFICE_OPS_PASSWORD);

const ADMIN_PATTERN = 'f1-26-6d-adm-%@example.invalid';
const USER_PATTERN = 'f1-26-6d-u-%@example.invalid';
const ORIGIN = 'https://admin.test';
const HOST = 'admin.test';
const APP_HOST = 'app.test';
const PASSWORD = 'violao-no-colo-do-admin-123';
const USER_PASSWORD = 'violao-no-colo-123';
const UA = 'f1-26-6d-test';
const IP = '203.0.113.9';
const REASON = 'chamado 6d-4711: pedido do titular';
const TZ = 'America/Rio_Branco';
const HOUR = 3_600_000;
const DESTRUCTIVE = [
  'admin.reset_progress',
  'admin.undo_progress_reset',
  'admin.disable_user',
  'admin.enable_user',
  'admin.revoke_sessions',
  'admin.schedule_deletion',
  'admin.cancel_deletion',
];

const base32Decode = (s: string): Buffer => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let val = 0;
  const out: number[] = [];
  for (const ch of s) {
    val = (val << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
};

describe.skipIf(!enabled)('admin: acoes destrutivas e auditoria (PostgreSQL real)', () => {
  let appDb: Database;
  let boDb: Database;
  let opsDb: Database;
  let mig: pg.Client;
  let config: ReturnType<typeof loadConfig>;
  let progress: ProgressService;
  const apps: FastifyInstance[] = [];
  const totpKey = randomBytes(32);

  const purge = async () => {
    const ids = `SELECT id FROM users WHERE email LIKE '${USER_PATTERN}'`;
    await mig.query(`DELETE FROM user_auth_events WHERE user_id IN (${ids})`);
    await mig.query(`DELETE FROM sync_batches WHERE user_id IN (${ids})`);
    await mig.query(`DELETE FROM users WHERE email LIKE $1`, [USER_PATTERN]);
    await mig.query(`DELETE FROM admin_accounts WHERE email LIKE $1`, [ADMIN_PATTERN]);
  };

  beforeAll(async () => {
    config = loadConfig(process.env);
    appDb = createPostgresDatabase(config.postgres);
    boDb = createPostgresDatabase({
      ...config.postgres,
      connectionString: undefined,
      user: 'cifrai_backoffice',
      password: process.env.PG_BACKOFFICE_PASSWORD,
    });
    opsDb = createPostgresDatabase({
      ...config.postgres,
      connectionString: undefined,
      user: 'cifrai_backoffice_ops',
      password: process.env.PG_BACKOFFICE_OPS_PASSWORD,
    });
    mig = new pg.Client({
      host: config.postgres.host,
      port: config.postgres.port,
      database: config.postgres.database,
      user: 'cifrai_mig',
      password: process.env.PG_MIG_PASSWORD,
    });
    await mig.connect();
    await purge();
    progress = new ProgressService({
      store: createPostgresProgressStore(appDb),
      catalog: testCatalog(),
      limits: { dailyEventQuota: 100_000 },
    });
  });
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((a) => a.close()));
  });
  afterAll(async () => {
    await purge();
    await mig.end();
    await Promise.all([appDb.close(), boDb.close(), opsDb.close()]);
  });

  async function createAdmin() {
    const email = `f1-26-6d-adm-${randomUUID().slice(0, 12)}@example.invalid`;
    const store = createPostgresAdminStore(boDb);
    let codes: string[] = [];
    const printed: string[] = [];
    const queue = [PASSWORD, PASSWORD];
    const io: BootstrapIo = {
      readPassword: async () => queue.shift() ?? '',
      readLine: async () => codes.shift() ?? '',
      print: (t) => {
        printed.push(t);
        const m = /chave:\s+([A-Z2-7]+)/.exec(t);
        if (m) codes = [hotp(base32Decode(m[1]!), totpStep(Date.now()))];
      },
    };
    const r = await runBootstrap(email, {
      store: createPostgresAdminStore(opsDb),
      hasher: createArgon2Hasher(),
      totpKey,
      io,
    });
    if (!r.ok) throw new Error('bootstrap falhou');
    const secret = base32Decode(/chave:\s+([A-Z2-7]+)/.exec(printed.join('\n'))![1]!);
    return { email, adminId: r.adminId, secret, store };
  }

  async function setup(role: 'owner' | 'viewer' = 'owner') {
    const admin = await createAdmin();
    if (role === 'viewer') {
      await mig.query(`UPDATE admin_accounts SET role = 'viewer' WHERE id = $1`, [admin.adminId]);
    }
    const app = await buildApp({
      config: { ...config, allowedOrigins: [] },
      db: appDb,
      silent: true,
      authLimits: LOOSE_LIMITS,
      admin: {
        config: {
          origin: ORIGIN,
          sessionSecret: 'admin-segredo-de-teste-com-mais-de-32-caracteres',
          totpKey,
          insecureDevCookie: false,
          cloudflareAccess: undefined,
        },
        store: admin.store,
        loginPerIp: { max: 1000, windowMs: 60_000 },
        actionsPerIp: { max: 1000, windowMs: 60_000 },
        limits: {
          loginFailuresPerAccount: { max: 50, windowMs: 60_000 },
          stepUpFailuresPerAdmin: { max: 50, windowMs: 60_000 },
          apiPerSession: { max: 1000, windowMs: 60_000 },
          actionsPerAdmin: { max: 1000, windowMs: 60_000 },
        },
      },
    });
    apps.push(app);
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
        headers: {
          host: HOST,
          'user-agent': UA,
          ...(method === 'POST' ? { origin: ORIGIN } : {}),
          ...headers,
        },
        remoteAddress: IP,
      });
    const code = (offset: number) => hotp(admin.secret, totpStep(Date.now()) + offset);
    const login = await call('POST', '/auth/login', {
      email: admin.email,
      password: PASSWORD,
      code: code(-1),
    });
    expect(login.statusCode).toBe(200);
    const c = login.cookies[0]!;
    const auth = {
      cookie: `${c.name}=${c.value}`,
      'x-csrf-token': login.json().csrfToken as string,
    };
    const stepUp = async () => {
      const r = await call('POST', '/auth/stepup', { code: code(0) }, auth);
      expect(r.statusCode).toBe(200);
    };
    let n = 0;
    /** Acao com chave nova por padrao; `key: null` omite o cabecalho. */
    const act = (url: string, payload: object | undefined, key: string | null = null) =>
      call('POST', url, payload, {
        ...auth,
        'idempotency-key': key ?? `chave-6d-${RUN}-${(n += 1)}`,
      });
    const actNoKey = (url: string, payload: object) => call('POST', url, payload, auth);
    const get = (url: string) => call('GET', url, undefined, { cookie: auth.cookie });
    const sessionId = async () =>
      (
        await mig.query<{ id: string }>(`SELECT id FROM admin_sessions WHERE admin_id = $1`, [
          admin.adminId,
        ])
      ).rows[0]!.id;
    return { ...admin, app, call, auth, stepUp, act, actNoKey, get, sessionId };
  }
  const RUN = randomUUID().slice(0, 8);

  const userCall = (app: FastifyInstance, url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { host: APP_HOST, origin: `https://${APP_HOST}` },
    });
  const meStatus = async (app: FastifyInstance, token: string) =>
    (
      await app.inject({
        method: 'GET',
        url: '/v1/auth/me',
        headers: { host: APP_HOST, authorization: `Bearer ${token}` },
      })
    ).statusCode;

  /** Usuario real do app (cadastro HTTP): hash argon2id, estado de progresso, sessao por token. */
  async function newUser(app: FastifyInstance) {
    const email = `f1-26-6d-u-${randomUUID().slice(0, 12)}@example.invalid`;
    const reg = await userCall(app, '/v1/auth/register', {
      email,
      password: USER_PASSWORD,
      birthDate: ADULT_BIRTH_DATE,
      delivery: 'token',
      timezone: TZ,
    });
    expect(reg.statusCode).toBe(201);
    const id = (await mig.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [email]))
      .rows[0]!.id;
    const user: AuthUser = {
      id,
      email,
      displayName: null,
      timezone: TZ,
      locale: 'pt-BR',
      leftHanded: false,
      createdAt: new Date().toISOString(),
    };
    return { id, email, token: reg.json().sessionToken as string, user };
  }
  const login = (app: FastifyInstance, email: string, password = USER_PASSWORD) =>
    userCall(app, '/v1/auth/login', { email, password, delivery: 'token' });

  let seq = 0;
  async function seedProgress(user: AuthUser, n = 3) {
    const device = randomUUID();
    const lessons = ['u01.l01', 'u01.l02', 'u01.l04'];
    const events = Array.from({ length: n }, (_, i) => ({
      eventId: randomUUID(),
      schemaVersion: 1,
      contentVersion: 'dev',
      deviceId: device,
      clientSeq: (seq += 1),
      clientTs: new Date(Date.now() - (5 + i) * HOUR).toISOString(),
      clientTz: TZ,
      type: 'lesson.completed',
      payload: {
        lessonId: lessons[i % lessons.length],
        exercisesTotal: 5,
        exercisesCorrect: 4,
        durationSeconds: 100,
      },
    }));
    const req = {
      deviceId: device,
      sentAt: new Date().toISOString(),
      events,
    } as unknown as SyncRequest;
    const out = await progress.sync(user, req);
    expect(out.response.results.every((r) => r.status === 'accepted')).toBe(true);
  }
  const stateOf = async (userId: string) =>
    (
      await mig.query<{
        xp_total: number;
        progress_epoch: number;
        rebuild_pending: boolean;
        events: number;
        archived: number;
      }>(
        `SELECT s.xp_total, s.progress_epoch, s.rebuild_pending,
                (SELECT count(*)::int FROM progress_events e WHERE e.user_id = s.user_id) AS events,
                (SELECT count(*)::int FROM progress_events_archive a WHERE a.user_id = s.user_id) AS archived
           FROM user_progress_state s WHERE s.user_id = $1`,
        [userId],
      )
    ).rows[0]!;
  const userRow = async (userId: string) =>
    (
      await mig.query<{
        disabled_at: Date | null;
        deletion_scheduled_for: Date | null;
        deletion_source: string | null;
      }>(`SELECT disabled_at, deletion_scheduled_for, deletion_source FROM users WHERE id = $1`, [
        userId,
      ])
    ).rows[0]!;
  const openSessions = async (userId: string) =>
    (
      await mig.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId],
      )
    ).rows[0]!.n;
  const auditOf = (adminId: string) =>
    mig
      .query<{
        action: string;
        result: string;
        details: string;
        target_user_id: string | null;
        reason: string | null;
        request_id: string | null;
      }>(
        `SELECT action, result, details, target_user_id, reason, request_id FROM admin_audit_log
          WHERE admin_id = $1 AND action = ANY($2::text[]) ORDER BY chain_seq`,
        [adminId, DESTRUCTIVE],
      )
      .then((r) => r.rows);

  it('toda acao: sem sessao 401, sem CSRF 403, sem step-up 403 STEP_UP_REQUIRED, sem efeito no banco', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    await seedProgress(u.user);
    const before = await stateOf(u.id);
    const urls = [
      `/users/${u.id}/reset-progress`,
      `/users/${u.id}/disable`,
      `/users/${u.id}/enable`,
      `/users/${u.id}/revoke-sessions`,
      `/users/${u.id}/deletion`,
      `/users/${u.id}/deletion/cancel`,
      '/progress-resets/1/undo',
    ];
    for (const url of urls) {
      const anon = await s.call(
        'POST',
        url,
        { reason: REASON },
        { 'idempotency-key': 'chave-anonima-1' },
      );
      expect(anon.statusCode, url).toBe(401);
      const noCsrf = await s.call(
        'POST',
        url,
        { reason: REASON },
        { cookie: s.auth.cookie, 'idempotency-key': 'chave-sem-csrf-1' },
      );
      expect(noCsrf.statusCode, url).toBe(403);
      const noStep = await s.act(url, { reason: REASON });
      expect(noStep.statusCode, url).toBe(403);
      expect(noStep.json().error.code).toBe('STEP_UP_REQUIRED');
    }
    expect(await stateOf(u.id)).toEqual(before);
    const row = await userRow(u.id);
    expect(row.disabled_at).toBeNull();
    expect(await openSessions(u.id)).toBe(1);
  });

  it('step-up expirado no banco (> 5 min): recusado sem efeito', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    await s.stepUp();
    await mig.query(
      `UPDATE admin_sessions SET stepup_at = now() - interval '6 minutes' WHERE id = $1`,
      [await s.sessionId()],
    );
    const res = await s.act(`/users/${u.id}/disable`, { reason: REASON });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('STEP_UP_REQUIRED');
    expect((await userRow(u.id)).disabled_at).toBeNull();
    // o banco reconfere o carimbo por conta propria (nao confia na API) e audita a recusa
    const direct = await mig.query<{ r: { ok: boolean; code?: string } }>(
      `SELECT cifrai.bo_disable_user($1, $2, $3, $4, 'f1-26-6d-stale', NULL, NULL) AS r`,
      [s.adminId, await s.sessionId(), u.id, REASON],
    );
    expect(direct.rows[0]!.r).toEqual({ ok: false, code: 'STEP_UP_REQUIRED' });
    expect((await auditOf(s.adminId)).map((a) => `${a.action}:${a.result}`)).toEqual([
      'admin.disable_user:denied',
    ]);
  });

  it('exige Idempotency-Key e motivo valido (400) sem tocar o banco', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    await s.stepUp();
    const url = `/users/${u.id}/disable`;
    const nokey = await s.actNoKey(url, { reason: REASON });
    expect(nokey.statusCode).toBe(400);
    expect(nokey.json().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    for (const p of [
      {},
      { reason: 'curto' },
      { reason: ' '.repeat(20) },
      { reason: 'x'.repeat(501) },
    ]) {
      const res = await s.act(url, p);
      expect(res.statusCode, JSON.stringify(p).slice(0, 40)).toBe(400);
    }
    expect((await userRow(u.id)).disabled_at).toBeNull();
    expect(await auditOf(s.adminId)).toEqual([]);
  });

  it('reset arquiva os eventos e bumpa a epoca; desfazer restaura; repetir a chave nao repete o efeito', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    await seedProgress(u.user, 3);
    await s.stepUp();
    const before = await stateOf(u.id);
    expect(before.events).toBe(3);
    expect(before.xp_total).toBeGreaterThan(0);

    const key = `chave-reset-${RUN}`;
    const r1 = await s.act(`/users/${u.id}/reset-progress`, { reason: REASON }, key);
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toMatchObject({
      ok: true,
      eventCount: 3,
      xpBefore: before.xp_total,
      progressEpoch: before.progress_epoch + 1,
    });
    const after = await stateOf(u.id);
    expect(after).toMatchObject({
      xp_total: 0,
      events: 0,
      archived: 3,
      progress_epoch: before.progress_epoch + 1,
    });

    // mesma chave + mesmo corpo: mesma resposta, sem 2o reset; corpo diferente: 409
    const r2 = await s.act(`/users/${u.id}/reset-progress`, { reason: REASON }, key);
    expect(r2.json()).toEqual(r1.json());
    expect(
      (await mig.query(`SELECT 1 FROM progress_resets WHERE user_id = $1`, [u.id])).rowCount,
    ).toBe(1);
    expect((await stateOf(u.id)).progress_epoch).toBe(before.progress_epoch + 1);
    const clash = await s.act(
      `/users/${u.id}/reset-progress`,
      { reason: `${REASON} (outro)` },
      key,
    );
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const resetId = r1.json().resetId as number;
    const undo = await s.act(`/progress-resets/${resetId}/undo`, { reason: REASON });
    expect(undo.statusCode).toBe(200);
    expect(undo.json()).toMatchObject({ ok: true, restoredEvents: 3, rebuildPending: true });
    const restored = await stateOf(u.id);
    expect(restored).toMatchObject({
      events: 3,
      archived: 0,
      rebuild_pending: true,
      progress_epoch: before.progress_epoch + 2,
    });
    const again = await s.act(`/progress-resets/${resetId}/undo`, { reason: REASON });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('ALREADY_UNDONE');
    expect((await s.act('/progress-resets/999999999/undo', { reason: REASON })).statusCode).toBe(
      404,
    );
  });

  it('desfazer fora dos 30 dias: 409 UNDO_WINDOW_EXPIRED; reset ja expurgado: 409 RESET_PURGED', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    await seedProgress(u.user, 2);
    await s.stepUp();
    const r = await s.act(`/users/${u.id}/reset-progress`, { reason: REASON });
    const id = r.json().resetId as number;
    await mig.query(
      `UPDATE progress_resets SET reset_at = now() - interval '31 days' WHERE id = $1`,
      [id],
    );
    const late = await s.act(`/progress-resets/${id}/undo`, { reason: REASON });
    expect(late.statusCode).toBe(409);
    expect(late.json().error.code).toBe('UNDO_WINDOW_EXPIRED');
    await mig.query(`UPDATE progress_resets SET purged_at = now() WHERE id = $1`, [id]);
    const purged = await s.act(`/progress-resets/${id}/undo`, { reason: REASON });
    expect(purged.json().error.code).toBe('RESET_PURGED');
  });

  it('desativar bloqueia o login do usuario e derruba a sessao; reativar libera', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    expect(await meStatus(s.app, u.token)).toBe(200);
    await s.stepUp();
    const dis = await s.act(`/users/${u.id}/disable`, { reason: REASON });
    expect(dis.statusCode).toBe(200);
    expect(dis.json().revoked).toBe(1);
    expect((await userRow(u.id)).disabled_at).not.toBeNull();
    expect(await openSessions(u.id)).toBe(0);
    expect(await meStatus(s.app, u.token)).toBe(401);
    const blocked = await login(s.app, u.email);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('ACCOUNT_DISABLED');
    const twice = await s.act(`/users/${u.id}/disable`, { reason: REASON });
    expect(twice.statusCode).toBe(409);
    expect(twice.json().error.code).toBe('ALREADY_DISABLED');

    const en = await s.act(`/users/${u.id}/enable`, { reason: REASON });
    expect(en.statusCode).toBe(200);
    expect((await userRow(u.id)).disabled_at).toBeNull();
    expect((await login(s.app, u.email)).statusCode).toBe(200);
    const notDis = await s.act(`/users/${u.id}/enable`, { reason: REASON });
    expect(notDis.json().error.code).toBe('NOT_DISABLED');
  });

  it('revogar sessoes derruba as sessoes do usuario sem desativar a conta', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    const second = await login(s.app, u.email);
    expect(second.statusCode).toBe(200);
    const token2 = second.json().sessionToken as string;
    await s.stepUp();
    const res = await s.act(`/users/${u.id}/revoke-sessions`, { reason: REASON });
    expect(res.statusCode).toBe(200);
    expect(res.json().revoked).toBeGreaterThanOrEqual(1);
    expect(await openSessions(u.id)).toBe(0);
    expect(await meStatus(s.app, u.token)).toBe(401);
    expect(await meStatus(s.app, token2)).toBe(401);
    expect((await userRow(u.id)).disabled_at).toBeNull();
    expect((await login(s.app, u.email)).statusCode).toBe(200);
  });

  it('exclusao pelo admin: janela de 7 dias com source=admin, imediata, repeticao recusada e cancelamento', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    await s.stepUp();
    const d = await s.act(`/users/${u.id}/deletion`, { reason: REASON });
    expect(d.statusCode).toBe(200);
    const row = await userRow(u.id);
    expect(row.deletion_source).toBe('admin');
    expect(row.disabled_at).not.toBeNull();
    const days = (row.deletion_scheduled_for!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
    expect(new Date(d.json().scheduledFor).getTime()).toBe(row.deletion_scheduled_for!.getTime());
    expect(await openSessions(u.id)).toBe(0);
    expect((await s.act(`/users/${u.id}/deletion`, { reason: REASON })).json().error.code).toBe(
      'ALREADY_SCHEDULED',
    );
    expect((await s.act(`/users/${u.id}/enable`, { reason: REASON })).json().error.code).toBe(
      'PENDING_DELETION',
    );
    const login403 = await login(s.app, u.email);
    expect(login403.statusCode).toBe(403);

    const c = await s.act(`/users/${u.id}/deletion/cancel`, { reason: REASON });
    expect(c.statusCode).toBe(200);
    const cleared = await userRow(u.id);
    expect(cleared).toMatchObject({
      deletion_scheduled_for: null,
      deletion_source: null,
      disabled_at: null,
    });
    expect(
      (await s.act(`/users/${u.id}/deletion/cancel`, { reason: REASON })).json().error.code,
    ).toBe('NOT_SCHEDULED');
    const imm = await s.act(`/users/${u.id}/deletion`, { reason: REASON, immediate: true });
    expect(imm.statusCode).toBe(200);
    expect((await userRow(u.id)).deletion_scheduled_for!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('viewer com step-up: 403 FORBIDDEN em toda acao, auditado como denied, sem efeito', async () => {
    const s = await setup('viewer');
    const u = await newUser(s.app);
    await seedProgress(u.user, 2);
    await s.stepUp();
    const before = await stateOf(u.id);
    for (const url of [
      `/users/${u.id}/reset-progress`,
      `/users/${u.id}/disable`,
      `/users/${u.id}/enable`,
      `/users/${u.id}/revoke-sessions`,
      `/users/${u.id}/deletion`,
      `/users/${u.id}/deletion/cancel`,
      '/progress-resets/1/undo',
    ]) {
      const res = await s.act(url, { reason: REASON });
      expect(res.statusCode, url).toBe(403);
      expect(res.json().error.code).toBe('FORBIDDEN');
    }
    expect(await stateOf(u.id)).toEqual(before);
    expect((await userRow(u.id)).disabled_at).toBeNull();
    const audit = await auditOf(s.adminId);
    expect(audit).toHaveLength(7);
    expect(audit.every((a) => a.result === 'denied' && a.details.includes('FORBIDDEN'))).toBe(true);
    // viewer le a auditoria
    expect((await s.get('/audit?limit=5')).statusCode).toBe(200);
  });

  it('usuario inexistente: 404 e a recusa fica auditada (COMMIT na recusa)', async () => {
    const s = await setup();
    await s.stepUp();
    const ghost = randomUUID();
    const res = await s.act(`/users/${ghost}/disable`, { reason: REASON });
    expect(res.statusCode).toBe(404);
    const audit = await auditOf(s.adminId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'admin.disable_user', result: 'denied' });
    expect(audit[0]!.details).toContain('USER_NOT_FOUND');
  });

  it('auditoria gravada (ok e denied) so com contagens/codigos, sem e-mail, senha, IP em claro nem token', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    await s.stepUp();
    await s.act(`/users/${u.id}/disable`, { reason: REASON });
    await s.act(`/users/${u.id}/disable`, { reason: REASON });
    await s.act(`/users/${u.id}/enable`, { reason: REASON });
    const audit = await auditOf(s.adminId);
    expect(audit.map((a) => `${a.action}:${a.result}`)).toEqual([
      'admin.disable_user:ok',
      'admin.disable_user:denied',
      'admin.enable_user:ok',
    ]);
    for (const a of audit) {
      expect(a.target_user_id).toBe(u.id);
      expect(a.request_id).toBeTruthy();
      for (const secret of [u.email, USER_PASSWORD, PASSWORD, u.token, IP]) {
        expect(a.details).not.toContain(secret);
      }
    }
  });

  it('GET /audit: pagina por cursor opaco, filtra, inclui denied, audita a propria leitura e nao vaza hash/sal/IP', async () => {
    const s = await setup();
    const u = await newUser(s.app);
    await s.stepUp();
    await s.act(`/users/${u.id}/disable`, { reason: REASON });
    await s.act(`/users/${u.id}/disable`, { reason: REASON }); // denied
    await s.act(`/users/${u.id}/enable`, { reason: REASON });

    expect((await s.call('GET', '/audit')).statusCode).toBe(401);
    const all: { chainSeq: number; action: string; result: string; targetUserId: string | null }[] =
      [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await s.get(
        `/audit?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.items.length).toBeLessThanOrEqual(2);
      all.push(...body.items);
      cursor = body.nextCursor;
      pages += 1;
      if (pages === 1) {
        expect(cursor).toEqual(expect.any(String));
        const raw = res.body;
        for (const forbidden of [
          'row_hash',
          'prev_hash',
          'pii_salt',
          'pii_digest',
          'rowHash',
          'ip',
          'userAgent',
          IP,
          UA,
        ]) {
          expect(raw, forbidden).not.toContain(forbidden);
        }
      }
    } while (cursor && pages < 60);
    const seqs = all.map((a) => a.chainSeq);
    expect(seqs).toEqual([...seqs].sort((a, b) => b - a));
    expect(new Set(seqs).size).toBe(seqs.length);
    const mine = all.filter((a) => a.targetUserId === u.id);
    expect(mine.map((a) => `${a.action}:${a.result}`)).toEqual([
      'admin.enable_user:ok',
      'admin.disable_user:denied',
      'admin.disable_user:ok',
    ]);

    const denied = await s.get(`/audit?result=denied&action=admin.disable_user&target=${u.id}`);
    expect(denied.json().items).toHaveLength(1);
    expect(denied.json().items[0]).toMatchObject({ code: 'ALREADY_DISABLED', result: 'denied' });

    // a leitura da trilha e auditada pelo banco (scope audit_log), uma linha por chamada
    const reads = await mig.query<{ details: string }>(
      `SELECT details FROM admin_audit_log WHERE admin_id = $1 AND action = 'admin.read' AND details::text LIKE '%audit_log%'`,
      [s.adminId],
    );
    expect(reads.rowCount).toBe(pages + 1);

    for (const qs of ['?limit=0', '?limit=101', '?result=x', '?target=1', '?foo=1']) {
      expect((await s.get(`/audit${qs}`)).statusCode, qs).toBe(400);
    }
    const forged = await s.get('/audit?cursor=AAAA');
    expect(forged.statusCode).toBe(400);
    expect(forged.json().error.code).toBe('INVALID_CURSOR');
  });

  it('/metrics/daily usa bo_metrics_daily; janela invalida vira InvalidRangeError (CA401) / 400 INVALID_RANGE', async () => {
    const s = await setup();
    const ok = await s.get('/metrics/daily?from=2001-02-03&to=2001-02-04');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ from: '2001-02-03', to: '2001-02-04' });
    expect((await s.get('/metrics/daily?from=2001-02-04&to=2001-02-03')).json().error.code).toBe(
      'INVALID_RANGE',
    );
    await expect(s.store.metricsDaily('2001-02-04', '2001-02-03')).rejects.toBeInstanceOf(
      InvalidRangeError,
    );
    await expect(s.store.metricsDaily('2000-01-01', '2002-01-01')).rejects.toBeInstanceOf(
      InvalidRangeError,
    );
  });
});
