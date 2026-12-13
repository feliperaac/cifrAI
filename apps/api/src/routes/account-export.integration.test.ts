// LGPD art. 18 (portabilidade e correcao) contra o PostgreSQL real: GET /v1/account/export e PATCH /v1/account/profile.
// Roda so com RUN_DB_TESTS=1 (Postgres efemero de `pnpm validate --db`). Usa so e-mails lgpd-exp-*@example.invalid.
import { randomUUID } from 'node:crypto';
import { AccountExportSchema } from '@cifrai/shared';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createPostgresDatabase, type Database } from '../db/postgres.js';
import { LOOSE_LIMITS, PASSWORD } from '../test-support/auth-http-suite.js';

const enabled = process.env.RUN_DB_TESTS === '1' && Boolean(process.env.PG_MIG_PASSWORD);
const EMAIL_PATTERN = 'lgpd-exp-%@example.invalid';
const RIO = 'America/Rio_Branco';
const HOST = 'app.test';

describe.skipIf(!enabled)('export e correcao de dados do titular (PostgreSQL real)', () => {
  let db: Database;
  let mig: pg.Client;
  let config: ReturnType<typeof loadConfig>;
  const apps: FastifyInstance[] = [];

  const purge = () => mig.query(`DELETE FROM users WHERE email LIKE $1`, [EMAIL_PATTERN]);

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

  async function setup() {
    const app = await buildApp({
      config: { ...config, allowedOrigins: [] },
      db,
      authLimits: LOOSE_LIMITS,
      silent: true,
    });
    apps.push(app);
    const call = async (
      method: 'GET' | 'POST' | 'PATCH',
      url: string,
      payload?: object,
      bearer?: string,
    ) =>
      app.inject({
        method,
        url,
        ...(payload ? { payload } : {}),
        headers: {
          host: HOST,
          origin: `https://${HOST}`,
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        remoteAddress: '203.0.113.50',
      });
    const register = async () => {
      const email = `lgpd-exp-${randomUUID().slice(0, 12)}@example.invalid`;
      const res = await call('POST', '/v1/auth/register', {
        email,
        password: PASSWORD,
        displayName: 'Pessoa Teste',
        birthDate: '1990-01-15',
        timezone: RIO,
        delivery: 'token',
      });
      expect(res.statusCode).toBe(201);
      const token = res.json().sessionToken as string;
      const deviceId = randomUUID();
      const synced = await call(
        'POST',
        '/v1/sync',
        {
          deviceId,
          sentAt: new Date().toISOString(),
          events: [
            {
              eventId: randomUUID(),
              type: 'daily_goal.set',
              schemaVersion: 1,
              payload: { goalXp: 30 },
              contentVersion: 'dev',
              deviceId,
              clientSeq: 1,
              clientTs: new Date().toISOString(),
              clientTz: RIO,
            },
          ],
        },
        token,
      );
      expect(synced.statusCode).toBe(200);
      return { email, id: res.json().user.id as string, token, deviceId };
    };
    return { call, register };
  }

  it('exporta so os dados do proprio titular (perfil, progresso, eventos, sessoes) sem segredos', async () => {
    const s = await setup();
    const a = await s.register();
    const b = await s.register();
    const res = await s.call('GET', '/v1/account/export', undefined, a.token);
    expect(res.statusCode).toBe(200);
    const out = AccountExportSchema.parse(res.json());
    expect(out.profile).toMatchObject({
      id: a.id,
      email: a.email,
      birthDate: '1990-01-15',
      timezone: RIO,
      hasPassword: true,
    });
    expect(out.progress.state?.dailyGoalXp).toBe(30);
    expect(out.progress.events).toHaveLength(1);
    expect(out.progress.events[0]).toMatchObject({ type: 'daily_goal.set', deviceId: a.deviceId });
    expect(out.progress.devices.map((d) => d.deviceId)).toEqual([a.deviceId]);
    expect(out.progress.eventsTruncated).toBe(false);
    expect(out.sessions.length).toBeGreaterThanOrEqual(1);
    expect(res.body).not.toContain(b.email);
    expect(res.body).not.toContain(b.id);
    expect(res.body).not.toContain(a.token);
    expect(res.body).not.toContain('argon2');
    expect(res.body).not.toMatch(/203\.0\.113\.50/);
    // V025: historico recente com IP so truncado (/24) e sem dado de outro titular.
    expect(out.authEvents.map((e) => e.eventType)).toContain('register');
    expect(
      out.authEvents.every((e) => e.ipTruncated === null || e.ipTruncated === '203.0.113.0/24'),
    ).toBe(true);
    expect(out.authEvents.some((e) => e.ipTruncated === '203.0.113.0/24')).toBe(true);
    expect(out.syncBatches).toHaveLength(1);
    expect(out.syncBatches[0]).toMatchObject({ accepted: 1, duplicate: 0, rejected: 0 });
    expect(out.syncBatches[0]?.ipTruncated).toBe('203.0.113.0/24');
  });

  it('audita account_export e profile_update em user_auth_events (aparecem no export seguinte)', async () => {
    const s = await setup();
    const a = await s.register();
    expect((await s.call('GET', '/v1/account/export', undefined, a.token)).statusCode).toBe(200);
    expect(
      (await s.call('PATCH', '/v1/account/profile', { leftHanded: true }, a.token)).statusCode,
    ).toBe(200);
    const rows = await mig.query<{ event_type: string; ip: string | null }>(
      `SELECT event_type, host(ip) AS ip FROM user_auth_events
        WHERE user_id = $1 AND event_type IN ('account_export', 'profile_update') ORDER BY id`,
      [a.id],
    );
    expect(rows.rows).toEqual([
      { event_type: 'account_export', ip: '203.0.113.50' },
      { event_type: 'profile_update', ip: '203.0.113.50' },
    ]);
    const again = AccountExportSchema.parse(
      (await s.call('GET', '/v1/account/export', undefined, a.token)).json(),
    );
    const types = again.authEvents.map((e) => e.eventType);
    expect(types).toContain('account_export');
    expect(types).toContain('profile_update');
    expect(JSON.stringify(again)).not.toContain('203.0.113.50');
  });

  it('corrige o perfil no banco, preserva o restante e rejeita campos nao editaveis', async () => {
    const s = await setup();
    const a = await s.register();
    const ok = await s.call(
      'PATCH',
      '/v1/account/profile',
      { displayName: 'Nome Corrigido', timezone: 'America/Sao_Paulo', leftHanded: true },
      a.token,
    );
    expect(ok.statusCode).toBe(200);
    const row = await mig.query<{
      display_name: string;
      timezone: string;
      locale: string;
      left_handed: boolean;
      email: string;
    }>(`SELECT display_name, timezone, locale, left_handed, email FROM users WHERE id = $1`, [
      a.id,
    ]);
    expect(row.rows[0]).toEqual({
      display_name: 'Nome Corrigido',
      timezone: 'America/Sao_Paulo',
      locale: 'pt-BR',
      left_handed: true,
      email: a.email,
    });
    const clear = await s.call('PATCH', '/v1/account/profile', { displayName: null }, a.token);
    expect(clear.json().user.displayName).toBeNull();
    const bad = await s.call(
      'PATCH',
      '/v1/account/profile',
      { email: 'x@example.invalid' },
      a.token,
    );
    expect(bad.statusCode).toBe(400);
    expect((await s.call('PATCH', '/v1/account/profile', { leftHanded: true })).statusCode).toBe(
      401,
    );
  });
});
