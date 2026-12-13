// F1-26.4 contra o PostgreSQL real: user_auth_events, sync_batches e contas bloqueadas. Roda so com RUN_DB_TESTS=1 E
// PG_MIG_PASSWORD (so existe no Postgres efemero de `pnpm validate --db`): a leitura das tabelas de log e do dono do
// schema, porque o papel da API (cifrai_app) so tem INSERT nelas (V012). A API roda com o papel real cifrai_app.
// Usa so e-mails f1-26-4-*@example.invalid e linhas de log marcadas com user-agent f1-26-4-*; remove tudo no fim.
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createPostgresDatabase, type Database } from '../db/postgres.js';
import { LOOSE_LIMITS, PASSWORD, collectingStream } from '../test-support/auth-http-suite.js';

const enabled = process.env.RUN_DB_TESTS === '1' && Boolean(process.env.PG_MIG_PASSWORD);

const EMAIL_PATTERN = 'f1-26-4-%@example.invalid';
const UA_PATTERN = 'f1-26-4-%';
const IP = '203.0.113.9';
const HOST = 'app.test';
const RIO = 'America/Rio_Branco';

describe.skipIf(!enabled)(
  'user_auth_events, sync_batches e conta bloqueada (PostgreSQL real)',
  () => {
    let db: Database;
    let mig: pg.Client;
    let config: ReturnType<typeof loadConfig>;
    const apps: FastifyInstance[] = [];

    const purge = async () => {
      await mig.query(`DELETE FROM users WHERE email LIKE $1`, [EMAIL_PATTERN]);
      await mig.query(`DELETE FROM user_auth_events WHERE user_agent LIKE $1`, [UA_PATTERN]);
      await mig.query(`DELETE FROM sync_batches WHERE user_agent LIKE $1`, [UA_PATTERN]);
    };

    beforeAll(async () => {
      config = loadConfig(process.env);
      db = createPostgresDatabase(config.postgres);
      mig = new pg.Client({
        host: config.postgres.host,
        port: config.postgres.port,
        database: config.postgres.database,
        user: 'cifrai_mig',
        password: process.env.PG_MIG_PASSWORD,
      });
      await mig.connect();
      await purge();
    });
    afterEach(async () => {
      await Promise.all(apps.splice(0).map((a) => a.close()));
    });
    afterAll(async () => {
      await purge();
      await mig.end();
      await db.close();
    });

    /** Cada teste tem um user-agent proprio: e a chave para ler as linhas de log (inclusive as sem user_id). */
    async function setup(database: Database = db) {
      const ua = `f1-26-4-${randomUUID()}`;
      const log = collectingStream();
      const app = await buildApp({
        config: { ...config, allowedOrigins: [] },
        db: database,
        authLimits: LOOSE_LIMITS,
        logStream: log.stream,
      });
      apps.push(app);
      const headers = { host: HOST, origin: `https://${HOST}`, 'user-agent': ua };
      const post = (url: string, payload: object, extra: Record<string, string> = {}) =>
        app.inject({
          method: 'POST',
          url,
          payload,
          headers: { ...headers, ...extra },
          remoteAddress: IP,
        });
      const register = async (delivery: 'cookie' | 'token' = 'token') => {
        const email = `f1-26-4-${randomUUID().slice(0, 12)}@example.invalid`;
        const res = await post('/v1/auth/register', {
          email,
          password: PASSWORD,
          birthDate: '1990-01-15',
          timezone: RIO,
          delivery,
        });
        expect(res.statusCode).toBe(201);
        return {
          email,
          id: res.json().user.id as string,
          bearer: { authorization: `Bearer ${res.json().sessionToken as string}` },
        };
      };
      const authEvents = async () =>
        (
          await mig.query<{
            event_type: string;
            reason: string | null;
            user_id: string | null;
            ip: string | null;
            user_agent: string;
            client_kind: string | null;
            raw: string;
          }>(
            `SELECT e.event_type, e.reason, e.user_id, host(e.ip) AS ip, e.user_agent, e.client_kind,
                  row_to_json(e)::text AS raw
             FROM user_auth_events e WHERE e.user_agent = $1 ORDER BY e.id`,
            [ua],
          )
        ).rows;
      const batches = async () =>
        (
          await mig.query<{
            user_id: string | null;
            device_id: string;
            accepted: number;
            duplicate: number;
            rejected: number;
            reject_codes: string;
            ip: string | null;
            duration_ms: number | null;
            progress_epoch: number | null;
            raw: string;
          }>(
            `SELECT b.user_id, b.device_id, b.accepted, b.duplicate, b.rejected, b.reject_codes, host(b.ip) AS ip,
                  b.duration_ms, b.progress_epoch,
                  row_to_json(b)::text AS raw
             FROM sync_batches b WHERE b.user_agent = $1 ORDER BY b.id`,
            [ua],
          )
        ).rows;
      return { app, post, register, authEvents, batches, headers, ua, logs: log.text };
    }
    type Ctx = Awaited<ReturnType<typeof setup>>;

    const goalEvent = (deviceId: string, seq: number) => ({
      eventId: randomUUID(),
      type: 'daily_goal.set',
      schemaVersion: 1,
      payload: { goalXp: 30 },
      contentVersion: 'dev',
      deviceId,
      clientSeq: seq,
      clientTs: new Date().toISOString(),
      clientTz: RIO,
    });
    const sync = (s: Ctx, bearer: { authorization: string }, deviceId: string, events: object[]) =>
      s.app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: { ...s.headers, ...bearer },
        payload: { deviceId, sentAt: new Date().toISOString(), events },
        remoteAddress: IP,
      });

    it('cadastro, login, falhas e logout gravam linhas com IP, UA e client_kind, sem e-mail nem segredo', async () => {
      const s = await setup();
      const u = await s.register('token');
      await s.post('/v1/auth/login', { email: u.email, password: PASSWORD, delivery: 'cookie' });
      await s.post('/v1/auth/login', { email: u.email, password: 'senha-errada-123' });
      await s.post('/v1/auth/login', {
        email: 'ninguem-f1-26-4@example.invalid',
        password: PASSWORD,
      });
      const out = await s.app.inject({
        method: 'POST',
        url: '/v1/auth/logout',
        headers: { ...s.headers, ...u.bearer },
        remoteAddress: IP,
      });
      expect(out.statusCode).toBe(204);

      const rows = await s.authEvents();
      expect(rows.map((r) => [r.event_type, r.reason, r.user_id, r.client_kind])).toEqual([
        ['register', null, u.id, 'native'],
        ['login_ok', null, u.id, 'web'],
        ['login_failed', 'bad_password', u.id, 'web'],
        ['login_failed', 'unknown_email', null, 'web'],
        ['logout', null, u.id, 'native'],
      ]);
      for (const r of rows) {
        expect(r.ip).toBe(IP);
        expect(r.user_agent).toBe(s.ua);
        expect(r.raw).not.toContain('example.invalid');
        expect(r.raw).not.toContain(PASSWORD);
        expect(r.raw).not.toContain('senha-errada');
        expect(r.raw).not.toContain(u.bearer.authorization.slice(7));
      }
    });

    it('o papel da API so insere: nao le nem apaga user_auth_events e sync_batches', async () => {
      for (const table of ['user_auth_events', 'sync_batches']) {
        await expect(
          db.withConnection((c) => c.query(`SELECT id FROM ${table} LIMIT 1`)),
        ).rejects.toMatchObject({ code: '42501' });
        await expect(
          db.withConnection((c) => c.query(`DELETE FROM ${table} WHERE id = -1`)),
        ).rejects.toMatchObject({ code: '42501' });
      }
    });

    it('sync grava um sync_batches com contagens e codigos de rejeicao, sem payload nem ids de evento', async () => {
      const s = await setup();
      const u = await s.register();
      const deviceId = randomUUID();
      const good = goalEvent(deviceId, 1);
      const unknownType = { ...goalEvent(deviceId, 2), type: 'tipo.inexistente' };
      expect((await sync(s, u.bearer, deviceId, [good, unknownType])).statusCode).toBe(200);
      expect((await sync(s, u.bearer, deviceId, [good])).statusCode).toBe(200);

      const rows = await s.batches();
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        user_id: u.id,
        device_id: deviceId,
        accepted: 1,
        duplicate: 0,
        rejected: 1,
        ip: IP,
      });
      expect(rows[0]!.duration_ms).toBeGreaterThanOrEqual(0);
      expect(rows[0]!.progress_epoch).toBe(0);
      expect(JSON.parse(rows[0]!.reject_codes)).toEqual({ UNSUPPORTED_EVENT_TYPE: 1 });
      expect(rows[1]).toMatchObject({ accepted: 0, duplicate: 1, rejected: 0 });
      expect(JSON.parse(rows[1]!.reject_codes)).toEqual({});
      for (const r of rows) {
        expect(r.raw).not.toContain(good.eventId);
        expect(r.raw).not.toContain('goalXp');
      }
    });

    it('falha ao gravar user_auth_events e sync_batches nao derruba cadastro, login, logout nem sync', async () => {
      const failing: Database = {
        ...db,
        withConnection: (fn) =>
          db.withConnection((conn) =>
            fn(
              new Proxy(conn, {
                get(target, prop, receiver) {
                  if (prop !== 'query') return Reflect.get(target, prop, receiver) as unknown;
                  return (sql: unknown, ...rest: unknown[]) =>
                    typeof sql === 'string' && /INTO (user_auth_events|sync_batches)/.test(sql)
                      ? Promise.reject(new Error('falha simulada'))
                      : (target.query as (...a: unknown[]) => Promise<unknown>)(sql, ...rest);
                },
              }),
            ),
          ),
      };
      const s = await setup(failing);
      const u = await s.register();
      const login = await s.post('/v1/auth/login', { email: u.email, password: PASSWORD });
      expect(login.statusCode).toBe(200);
      const bad = await s.post('/v1/auth/login', { email: u.email, password: 'senha-errada-123' });
      expect(bad.statusCode).toBe(401);
      const deviceId = randomUUID();
      const res = await sync(s, u.bearer, deviceId, [goalEvent(deviceId, 1)]);
      expect(res.statusCode).toBe(200);
      expect(res.json().results[0].status).toBe('accepted');
      const out = await s.app.inject({
        method: 'POST',
        url: '/v1/auth/logout',
        headers: { ...s.headers, ...u.bearer },
        remoteAddress: IP,
      });
      expect(out.statusCode).toBe(204);
      expect(await s.authEvents()).toEqual([]);
      expect(await s.batches()).toEqual([]);
      expect(s.logs()).toContain('activity.auth_event.failed');
      expect(s.logs()).toContain('activity.sync_batch.failed');
    });

    const disable = (id: string, kind: 'disabled' | 'pending' | 'active') =>
      mig.query(
        kind === 'pending'
          ? `UPDATE users SET disabled_at = now(), deletion_requested_at = now(), deletion_source = 'self',
                  deletion_scheduled_for = now() + interval '7 days' WHERE id = $1`
          : kind === 'disabled'
            ? `UPDATE users SET disabled_at = now() WHERE id = $1`
            : `UPDATE users SET disabled_at = NULL, deletion_requested_at = NULL, deletion_source = NULL,
                  deletion_scheduled_for = NULL WHERE id = $1`,
        [id],
      );

    it.each([
      ['disabled', 'ACCOUNT_DISABLED'],
      ['pending', 'ACCOUNT_PENDING_DELETION'],
    ] as const)(
      '%s: login, me, guard e sync dao 403 %s; senha errada nao revela; reativar restaura',
      async (kind, code) => {
        const s = await setup();
        const u = await s.register('cookie');
        const normal = await s.post('/v1/auth/login', { email: u.email, password: PASSWORD });
        expect(normal.statusCode).toBe(200);
        const cookies = {
          '__Host-cifrai_sid': normal.cookies.find((c) => c.name === '__Host-cifrai_sid')!.value,
        };
        const get = (url: string) =>
          s.app.inject({ method: 'GET', url, headers: { host: HOST }, cookies });

        await disable(u.id, kind);

        const login = await s.post('/v1/auth/login', { email: u.email, password: PASSWORD });
        expect(login.statusCode).toBe(403);
        expect(login.json().error.code).toBe(code);
        const wrong = await s.post('/v1/auth/login', {
          email: u.email,
          password: 'senha-errada-123',
        });
        expect(wrong.statusCode).toBe(401);
        expect(wrong.json().error.code).toBe('INVALID_CREDENTIALS');

        const me = await get('/v1/auth/me');
        expect(me.statusCode).toBe(403);
        expect(me.json().error.code).toBe(code);
        expect(me.cookies.find((c) => c.name === '__Host-cifrai_sid')?.value).toBe('');
        expect((await get('/v1/progress')).statusCode).toBe(403);
        const deviceId = randomUUID();
        const blockedSync = await sync(
          s,
          { authorization: `Bearer ${cookies['__Host-cifrai_sid']}` },
          deviceId,
          [goalEvent(deviceId, 1)],
        );
        expect(blockedSync.statusCode).toBe(403);
        expect(blockedSync.json().error.code).toBe(code);
        expect(await s.batches()).toEqual([]);

        const events = await s.authEvents();
        expect(events.map((e) => [e.event_type, e.reason])).toEqual([
          ['register', null],
          ['login_ok', null],
          ['login_failed', kind === 'pending' ? 'pending_deletion' : 'account_disabled'],
          ['login_failed', 'bad_password'],
        ]);

        await disable(u.id, 'active');
        expect(
          (await s.post('/v1/auth/login', { email: u.email, password: PASSWORD })).statusCode,
        ).toBe(200);
        expect((await get('/v1/auth/me')).statusCode).toBe(200);
      },
    );
  },
);
