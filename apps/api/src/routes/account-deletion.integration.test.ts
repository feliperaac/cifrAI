// F1-26.5 contra o PostgreSQL real: exclusao de conta pelo titular (agendar, cancelar, executar). Roda so com RUN_DB_TESTS=1 E
// PG_MIG_PASSWORD e PG_SCHEDULER_PASSWORD (so existem no Postgres efemero de `pnpm validate --db`). A API roda como
// cifrai_app; a execucao usa o papel cifrai_scheduler (bo_list_due_deletions/bo_execute_deletion) e o mig le as tabelas para conferir.
// Usa so e-mails f1-26-5-*@example.invalid e user-agent f1-26-5-*; remove o que puder no fim (admin_audit_log e deletion_ledger
// sao append-only e ficam: so em banco efemero).
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AccountDeletionExecutor, deletionHmac } from '../account/executor.js';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createPostgresDatabase, type Database } from '../db/postgres.js';
import { createPostgresDeletionExecutionStore } from '../repositories/account-repository.js';
import { LOOSE_LIMITS, PASSWORD, collectingStream } from '../test-support/auth-http-suite.js';

const enabled =
  process.env.RUN_DB_TESTS === '1' &&
  Boolean(process.env.PG_MIG_PASSWORD) &&
  Boolean(process.env.PG_SCHEDULER_PASSWORD);

const EMAIL_PATTERN = 'f1-26-5-%@example.invalid';
const UA_PATTERN = 'f1-26-5-%';
const IP = '203.0.113.9';
const HOST = 'app.test';
const RIO = 'America/Rio_Branco';
const KEY = { secret: Buffer.alloc(32, 9), version: 41 };

describe.skipIf(!enabled)('exclusao de conta pelo titular (PostgreSQL real)', () => {
  let db: Database;
  let schDb: Database;
  let mig: pg.Client;
  let config: ReturnType<typeof loadConfig>;
  let executor: AccountDeletionExecutor;
  const apps: FastifyInstance[] = [];

  const purge = async () => {
    await mig.query(`DELETE FROM users WHERE email LIKE $1`, [EMAIL_PATTERN]);
    await mig.query(`DELETE FROM user_auth_events WHERE user_agent LIKE $1`, [UA_PATTERN]);
    await mig.query(`DELETE FROM sync_batches WHERE user_agent LIKE $1`, [UA_PATTERN]);
  };

  beforeAll(async () => {
    config = loadConfig(process.env);
    db = createPostgresDatabase(config.postgres);
    schDb = createPostgresDatabase({
      ...config.postgres,
      connectionString: undefined,
      user: 'cifrai_scheduler', // N1: executor no papel minimo do agendador (V022)
      password: process.env.PG_SCHEDULER_PASSWORD,
      poolMax: 4,
    });
    executor = new AccountDeletionExecutor(createPostgresDeletionExecutionStore(schDb), KEY);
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
    await Promise.all([db.close(), schDb.close()]);
  });

  async function setup() {
    const ua = `f1-26-5-${randomUUID()}`;
    const log = collectingStream();
    const app = await buildApp({
      config: { ...config, allowedOrigins: [] },
      db,
      authLimits: LOOSE_LIMITS,
      logStream: log.stream,
    });
    apps.push(app);
    const headers = { host: HOST, origin: `https://${HOST}`, 'user-agent': ua };
    const call = (
      method: 'POST' | 'DELETE' | 'GET',
      url: string,
      payload?: object,
      extra: Record<string, string> = {},
    ) =>
      app.inject({
        method,
        url,
        ...(payload ? { payload } : {}),
        headers: { ...headers, ...extra },
        remoteAddress: IP,
      });
    const register = async () => {
      const email = `f1-26-5-${randomUUID().slice(0, 12)}@example.invalid`;
      const res = await call('POST', '/v1/auth/register', {
        email,
        password: PASSWORD,
        displayName: 'Pessoa Teste',
        birthDate: '1990-01-15',
        timezone: RIO,
        delivery: 'token',
      });
      expect(res.statusCode).toBe(201);
      const bearer = { authorization: `Bearer ${res.json().sessionToken as string}` };
      const id = res.json().user.id as string;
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
        bearer,
      );
      expect(synced.statusCode).toBe(200);
      return { email, id, bearer };
    };
    const del = (bearer: { authorization: string }, over: object = {}) =>
      call(
        'POST',
        '/v1/account/deletion',
        { confirmation: 'EXCLUIR', password: PASSWORD, ...over },
        bearer,
      );
    const cancel = (email: string, password = PASSWORD) =>
      call('DELETE', '/v1/account/deletion', { email, password });
    return { call, register, del, cancel, headers, ua, logs: log.text };
  }

  const userRow = async (id: string) =>
    (
      await mig.query<{
        disabled_at: Date | null;
        deletion_scheduled_for: Date | null;
        deletion_requested_at: Date | null;
        deletion_source: string | null;
      }>(
        `SELECT disabled_at, deletion_scheduled_for, deletion_requested_at, deletion_source FROM users WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const count = async (sql: string, id: string) =>
    Number((await mig.query<{ n: string }>(sql, [id])).rows[0]!.n);
  const makeDue = (id: string) =>
    mig.query(
      `UPDATE users SET deletion_scheduled_for = now() - interval '1 minute',
              deletion_requested_at = now() - interval '7 days' WHERE id = $1`,
      [id],
    );

  it('senha errada e palavra errada nao agendam nada nem revogam sessao', async () => {
    const s = await setup();
    const u = await s.register();
    const wrong = await s.del(u.bearer, { password: 'errada-123456' });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error.code).toBe('INVALID_CREDENTIALS');
    const noWord = await s.del(u.bearer, { confirmation: 'excluir' });
    expect(noWord.statusCode).toBe(400);
    expect(await userRow(u.id)).toMatchObject({
      disabled_at: null,
      deletion_scheduled_for: null,
      deletion_source: null,
    });
    expect((await s.call('GET', '/v1/auth/me', undefined, u.bearer)).statusCode).toBe(200);
  });

  it('agenda em 7 dias: grava as colunas, revoga sessoes e bloqueia login, me e sync; cancelar restaura', async () => {
    const s = await setup();
    const u = await s.register();
    const other = await s.register();
    const res = await s.del(u.bearer);
    expect(res.statusCode).toBe(200);
    const row = (await userRow(u.id))!;
    expect(row.deletion_source).toBe('self');
    expect(row.disabled_at).not.toBeNull();
    expect(row.disabled_at!.getTime()).toBe(row.deletion_requested_at!.getTime());
    const days =
      (row.deletion_scheduled_for!.getTime() - row.deletion_requested_at!.getTime()) / 86_400_000;
    expect(days).toBeCloseTo(7, 5);
    expect(res.json().scheduledFor).toBe(row.deletion_scheduled_for!.toISOString());
    expect(
      await count(
        `SELECT count(*) AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL`,
        u.id,
      ),
    ).toBe(0);

    const login = await s.call('POST', '/v1/auth/login', { email: u.email, password: PASSWORD });
    expect(login.statusCode).toBe(403);
    expect(login.json().error).toMatchObject({
      code: 'ACCOUNT_PENDING_DELETION',
      details: { scheduledFor: res.json().scheduledFor },
    });
    expect((await s.call('GET', '/v1/auth/me', undefined, u.bearer)).statusCode).toBe(401);
    expect(
      (
        await s.call(
          'POST',
          '/v1/sync',
          { deviceId: randomUUID(), sentAt: new Date().toISOString(), events: [] },
          u.bearer,
        )
      ).statusCode,
    ).toBe(401);

    const events = (
      await mig.query<{ event_type: string; reason: string | null }>(
        `SELECT event_type, reason FROM user_auth_events WHERE user_id = $1 ORDER BY id`,
        [u.id],
      )
    ).rows.map((e) => [e.event_type, e.reason]);
    expect(events).toEqual([
      ['register', null],
      ['deletion_requested', null],
      ['login_failed', 'pending_deletion'],
    ]);

    const back = await s.cancel(u.email);
    expect(back.statusCode).toBe(200);
    expect(await userRow(u.id)).toMatchObject({
      disabled_at: null,
      deletion_scheduled_for: null,
      deletion_requested_at: null,
      deletion_source: null,
    });
    expect(
      (await s.call('POST', '/v1/auth/login', { email: u.email, password: PASSWORD })).statusCode,
    ).toBe(200);
    expect(
      (
        await mig.query(
          `SELECT 1 FROM user_auth_events WHERE user_id = $1 AND event_type = 'deletion_cancelled'`,
          [u.id],
        )
      ).rowCount,
    ).toBe(1);
    expect(await userRow(other.id)).toMatchObject({
      disabled_at: null,
      deletion_scheduled_for: null,
    });
    // cancelar de novo: nao ha mais exclusao pendente
    const again = await s.cancel(u.email);
    expect(again.statusCode).toBe(401);
    expect(again.json().error.code).toBe('INVALID_CREDENTIALS');
    expect((await s.cancel(u.email, 'errada-123456')).statusCode).toBe(401);
  });

  it('antes do vencimento o executor nao apaga; vencida (janela de 7 dias) anonimiza e deixa so o ledger HMAC', async () => {
    const s = await setup();
    const u = await s.register();
    const bystander = await s.register();
    await s.call('POST', '/v1/auth/login', { email: u.email, password: 'errada-123456' });
    expect((await s.del(u.bearer)).statusCode).toBe(200);

    const early = await executor.runDue();
    expect(early.executed).toBe(0);
    expect(await userRow(u.id)).not.toBeUndefined();

    await makeDue(u.id);
    // vencida: o titular nao cancela mais por aqui
    const late = await s.cancel(u.email);
    expect(late.statusCode).toBe(401); // N5: sem oraculo de credencial valida
    expect(late.json().error.code).toBe('INVALID_CREDENTIALS');

    const authIds = (
      await mig.query<{ id: string }>(`SELECT id FROM user_auth_events WHERE user_id = $1`, [u.id])
    ).rows.map((r) => r.id);
    const batchIds = (
      await mig.query<{ id: string }>(`SELECT id FROM sync_batches WHERE user_id = $1`, [u.id])
    ).rows.map((r) => r.id);
    expect(authIds.length).toBeGreaterThan(2);
    expect(batchIds).toHaveLength(1);
    expect(await count(`SELECT count(*) AS n FROM progress_events WHERE user_id = $1`, u.id)).toBe(
      1,
    );

    const run = await executor.runDue();
    expect(run).toMatchObject({ executed: 1, failed: 0 });
    await expectErased(u, authIds, batchIds, 'self');
    expect(await userRow(bystander.id)).toMatchObject({ disabled_at: null });
    expect(
      (await s.call('POST', '/v1/auth/login', { email: bystander.email, password: PASSWORD }))
        .statusCode,
    ).toBe(200);

    // idempotencia: rodar de novo nao faz nada; chamar a funcao para quem ja nao existe e recusa auditada
    expect(await executor.runDue()).toMatchObject({ executed: 0, failed: 0 });
    expect(
      await createPostgresDeletionExecutionStore(schDb).execute(
        u.id,
        KEY.version,
        KEY.secret,
        'f1-26-5-again',
      ),
    ).toEqual({ ok: false, code: 'USER_NOT_FOUND' });
    const ledgerRows = await mig.query(`SELECT 1 FROM deletion_ledger WHERE user_hmac = $1`, [
      deletionHmac(u.id, KEY),
    ]);
    expect(ledgerRows.rowCount).toBe(1);
  });

  it('exclusao imediata: conta bloqueada na hora, nao cancelavel, e o executor apaga na proxima rodada', async () => {
    const s = await setup();
    const u = await s.register();
    const res = await s.del(u.bearer, { immediate: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().immediate).toBe(true);
    expect(
      (await s.call('POST', '/v1/auth/login', { email: u.email, password: PASSWORD })).statusCode,
    ).toBe(403);
    const cancelled = await s.cancel(u.email);
    // N5: credencial certa mas nao cancelavel = mesma 401 de credencial invalida
    expect(cancelled.statusCode).toBe(401);
    expect(cancelled.json().error.code).toBe('INVALID_CREDENTIALS');

    const authIds = (
      await mig.query<{ id: string }>(`SELECT id FROM user_auth_events WHERE user_id = $1`, [u.id])
    ).rows.map((r) => r.id);
    const batchIds = (
      await mig.query<{ id: string }>(`SELECT id FROM sync_batches WHERE user_id = $1`, [u.id])
    ).rows.map((r) => r.id);
    expect(await executor.runDue()).toMatchObject({ executed: 1, failed: 0 });
    await expectErased(u, authIds, batchIds, 'self');
    // apos apagar: o login e igual ao de e-mail desconhecido
    const gone = await s.call('POST', '/v1/auth/login', { email: u.email, password: PASSWORD });
    expect(gone.statusCode).toBe(401);
    expect(gone.json().error.code).toBe('INVALID_CREDENTIALS');
  });

  it('funcao de execucao recusa conta fora do prazo e o papel da API nao a executa nem le o ledger', async () => {
    const s = await setup();
    const u = await s.register();
    await s.del(u.bearer);
    const denied = await createPostgresDeletionExecutionStore(schDb).execute(
      u.id,
      KEY.version,
      KEY.secret,
      'f1-26-5-notdue',
    );
    expect(denied).toEqual({ ok: false, code: 'NOT_DUE' });
    expect(await userRow(u.id)).not.toBeUndefined();
    await expect(
      db.withConnection((c) =>
        c.query(`SELECT cifrai.bo_execute_deletion($1::uuid, $3::smallint, $2::bytea, 'x')`, [
          u.id,
          KEY.secret,
          KEY.version,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      db.withConnection((c) => c.query(`SELECT user_hmac FROM deletion_ledger LIMIT 1`)),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('sync_batches grava duration_ms e progress_epoch', async () => {
    const s = await setup();
    const u = await s.register();
    const r = (
      await mig.query<{ duration_ms: number | null; progress_epoch: number | null }>(
        `SELECT duration_ms, progress_epoch FROM sync_batches WHERE user_id = $1`,
        [u.id],
      )
    ).rows;
    expect(r).toHaveLength(1);
    expect(r[0]!.duration_ms).toBeGreaterThanOrEqual(0);
    expect(r[0]!.progress_epoch).toBe(0);
  });

  async function expectErased(
    u: { id: string; email: string },
    authIds: string[],
    batchIds: string[],
    source: string,
  ) {
    expect(await userRow(u.id)).toBeUndefined();
    for (const table of ['sessions', 'progress_events', 'user_progress_state', 'daily_activity']) {
      expect(await count(`SELECT count(*) AS n FROM ${table} WHERE user_id = $1`, u.id)).toBe(0);
    }
    for (const [table, ids] of [
      ['user_auth_events', authIds],
      ['sync_batches', batchIds],
    ] as const) {
      const rows = (
        await mig.query<{ user_id: string | null; ip: string | null; user_agent: string | null }>(
          `SELECT user_id, host(ip) AS ip, user_agent FROM ${table} WHERE id = ANY($1::bigint[])`,
          [ids],
        )
      ).rows;
      expect(rows).toHaveLength(ids.length);
      for (const r of rows) expect(r).toEqual({ user_id: null, ip: null, user_agent: null });
    }
    const hmac = deletionHmac(u.id, KEY);
    const ledger = (
      await mig.query<{ source: string; hmac_key_version: number; raw: string }>(
        `SELECT l.source, l.hmac_key_version, row_to_json(l)::text AS raw FROM deletion_ledger l WHERE l.user_hmac = $1`,
        [hmac],
      )
    ).rows;
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ source: source, hmac_key_version: KEY.version });
    expect(ledger[0]!.raw).not.toContain(u.id);
    expect(ledger[0]!.raw).not.toContain(u.email);
    const audit = (
      await mig.query<{ action: string; result: string; raw: string }>(
        `SELECT a.action, a.result, row_to_json(a)::text AS raw FROM admin_audit_log a WHERE a.target_user_id = $1`,
        [u.id],
      )
    ).rows;
    expect(audit.some((a) => a.action === 'system.execute_deletion' && a.result === 'ok')).toBe(
      true,
    );
    for (const a of audit) {
      expect(a.raw).not.toContain(u.email);
      expect(a.raw).not.toContain('Pessoa Teste');
      expect(a.raw).not.toContain(IP);
    }
  }
});
