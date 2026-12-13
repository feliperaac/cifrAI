// F1-26.6b contra o PostgreSQL real: leituras do back-office (views admin_v_* pelo papel cifrai_backoffice), paginacao por
// cursor, filtros, busca sem injecao, auditoria `admin.read`, ausencia de colunas sensiveis e bo_admin_get apos reinicio.
// Roda so com RUN_DB_TESTS=1 E PG_MIG_PASSWORD e PG_BACKOFFICE_PASSWORD (Postgres efemero de `pnpm validate --db`).
// Dados: so e-mails f1-26-6b-*@example.invalid; metricas numa janela de 2001 (isolada de outros testes).
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hotp, totpStep } from '../admin/totp.js';
import { buildApp } from '../app.js';
import { createArgon2Hasher } from '../auth/password.js';
import { runBootstrap, type BootstrapIo } from '../cli/bootstrap.js';
import { loadConfig } from '../config.js';
import { createPostgresDatabase, type Database } from '../db/postgres.js';
import { createPostgresAdminStore } from '../repositories/admin-repository.js';

const enabled =
  process.env.RUN_DB_TESTS === '1' &&
  Boolean(process.env.PG_MIG_PASSWORD) &&
  Boolean(process.env.PG_BACKOFFICE_PASSWORD) &&
  Boolean(process.env.PG_BACKOFFICE_OPS_PASSWORD);

const ADMIN_PATTERN = 'f1-26-6b-adm-%@example.invalid';
const USER_PATTERN = 'f1-26-6b-%@example.invalid';
const ORIGIN = 'https://admin.test';
const HOST = 'admin.test';
const PASSWORD = 'violao-no-colo-do-admin-123';
const UA = 'f1-26-6b-test';
const RUN = randomUUID().slice(0, 8);
const CANARY_HASH = 'argon2id$CANARY-PASSWORD-HASH';
const CANARY_GOOGLE = 'google-sub-CANARY';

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

describe.skipIf(!enabled)('admin: leituras (PostgreSQL real)', () => {
  const CANARY_TOKEN = randomBytes(32);
  let appDb: Database;
  let boDb: Database;
  let opsDb: Database;
  let mig: pg.Client;
  let config: ReturnType<typeof loadConfig>;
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
    const email = `f1-26-6b-adm-${randomUUID().slice(0, 12)}@example.invalid`;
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

  const adminConfig = () => ({
    origin: ORIGIN,
    sessionSecret: 'admin-segredo-de-teste-com-mais-de-32-caracteres',
    totpKey,
    insecureDevCookie: false,
    cloudflareAccess: undefined,
  });

  async function boot(store: ReturnType<typeof createPostgresAdminStore>) {
    const app = await buildApp({
      config: { ...config, allowedOrigins: [] },
      db: appDb,
      silent: true,
      admin: { config: adminConfig(), store, loginPerIp: { max: 1000, windowMs: 60_000 } },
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
        remoteAddress: '203.0.113.9',
      });
    return { app, call };
  }

  async function setup() {
    const admin = await createAdmin();
    const { app, call } = await boot(admin.store);
    const code = (offset: number) => hotp(admin.secret, totpStep(Date.now()) + offset);
    /** Anti-replay do TOTP: cada login do mesmo admin precisa de um passo novo (-1, 0, +1). */
    const session = async (offset = -1) => {
      const res = await call('POST', '/auth/login', {
        email: admin.email,
        password: PASSWORD,
        code: code(offset),
      });
      expect(res.statusCode).toBe(200);
      const c = res.cookies[0]!;
      return {
        cookie: { cookie: `${c.name}=${c.value}` },
        csrf: res.json().csrfToken as string,
      };
    };
    const get = (url: string, cookie: Record<string, string>) =>
      call('GET', url, undefined, cookie);
    return { ...admin, app, call, code, session, get };
  }

  interface SeedUser {
    id: string;
    email: string;
  }
  /** Cria usuarios; `at` fixa o created_at (varios com o MESMO instante testam o desempate por id). */
  async function seedUsers(
    n: number,
    opts: {
      tag: string;
      at?: string;
      google?: boolean;
      disabled?: boolean;
      deletion?: boolean;
      emailSuffix?: string;
    },
  ): Promise<SeedUser[]> {
    const out: SeedUser[] = [];
    for (let i = 0; i < n; i += 1) {
      const email = `f1-26-6b-${RUN}-${opts.tag}${i}${opts.emailSuffix ?? ''}@example.invalid`;
      const r = await mig.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, google_sub, display_name, created_at, disabled_at, deletion_scheduled_for,
                            deletion_requested_at, deletion_source)
         VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now()), $6, $7, $8, $9) RETURNING id`,
        [
          email,
          opts.google ? null : CANARY_HASH,
          opts.google ? `${CANARY_GOOGLE}-${randomUUID()}` : null,
          `Nome ${opts.tag}${i}`,
          opts.at ?? null,
          opts.disabled || opts.deletion ? new Date() : null,
          opts.deletion ? new Date(Date.now() + 86_400_000) : null,
          opts.deletion ? new Date() : null,
          opts.deletion ? 'self' : null,
        ],
      );
      out.push({ id: r.rows[0]!.id, email });
    }
    return out;
  }

  const queryOf = (tag: string) => `${RUN}-${tag}`;

  async function pageAll(
    get: (u: string) => Promise<{ statusCode: number; json(): unknown }>,
    base: string,
    limit: number,
  ) {
    const pages: { items: { id: string }[]; nextCursor: string | null }[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 50; guard += 1) {
      const sep = base.includes('?') ? '&' : '?';
      const res = await get(
        `${base}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(res.statusCode).toBe(200);
      const body = res.json() as (typeof pages)[number];
      pages.push(body);
      cursor = body.nextCursor;
      if (!cursor) break;
    }
    return pages;
  }

  const readAudit = (adminId: string) =>
    mig
      .query<{ action: string; result: string; details: string; target_user_id: string | null }>(
        `SELECT action, result, details, target_user_id FROM admin_audit_log
          WHERE admin_id = $1 AND action IN ('admin.read', 'admin.get') ORDER BY chain_seq`,
        [adminId],
      )
      .then((r) => r.rows);

  it('lista: paginacao por cursor estavel (empates de created_at) e sem repeticao mesmo com insercao entre paginas', async () => {
    const s = await setup();
    const { cookie } = await s.session();
    const tied = await seedUsers(5, { tag: 'pg', at: '2001-02-03T04:05:06.123456Z' });
    const older = await seedUsers(3, { tag: 'pg-old', at: '2001-02-03T04:05:05.000001Z' });
    const all = [...tied, ...older];
    const q = `/users?q=${queryOf('pg')}`;
    const expected = (
      await mig.query<{ id: string }>(
        `SELECT id FROM users WHERE email LIKE $1 ORDER BY created_at DESC, id DESC`,
        [`f1-26-6b-${RUN}-pg%`],
      )
    ).rows.map((r) => r.id);
    expect(expected).toHaveLength(all.length);

    const pages = await pageAll((u) => s.get(u, cookie), q, 3);
    expect(pages.map((p) => p.items.length)).toEqual([3, 3, 2]);
    expect(pages.flatMap((p) => p.items.map((i) => i.id))).toEqual(expected);
    expect(pages.at(-1)!.nextCursor).toBeNull();

    // Um usuario NOVO (mais recente) entre a 1a e a 2a pagina nao repete nem pula nenhum.
    const first = await s.get(`${q}&limit=3`, cookie);
    await seedUsers(1, { tag: 'pg-new' });
    const second = await s.get(
      `${q}&limit=3&cursor=${encodeURIComponent(first.json().nextCursor)}`,
      cookie,
    );
    expect(second.json().items.map((i: { id: string }) => i.id)).toEqual(expected.slice(3, 6));
  });

  it('lista: limite maximo; cursor adulterado ou de outro tipo e 400', async () => {
    const s = await setup();
    const { cookie } = await s.session();
    expect((await s.get('/users?limit=100', cookie)).statusCode).toBe(200);
    expect((await s.get('/users?limit=101', cookie)).statusCode).toBe(400);
    const forged = Buffer.from(
      JSON.stringify({ t: "2001-01-01T00:00:00.000000Z'; DROP TABLE users;--", i: randomUUID() }),
    ).toString('base64url');
    for (const c of [forged, 'AAAA', Buffer.from('{}').toString('base64url')]) {
      const res = await s.get(`/users?cursor=${c}`, cookie);
      expect(res.statusCode, c).toBe(400);
      expect(res.json().error.code).toBeDefined();
    }
    // cursor de id numerico (log) usado na lista (id uuid): recusado, nao vira erro 500 do Postgres
    const bigintCursor = Buffer.from(
      JSON.stringify({ t: '2001-01-01T00:00:00.000000Z', i: '123' }),
    ).toString('base64url');
    expect((await s.get(`/users?cursor=${bigintCursor}`, cookie)).statusCode).toBe(400);
  });

  it('filtros: status, provedor e intervalo de cadastro', async () => {
    const s = await setup();
    const { cookie } = await s.session();
    await seedUsers(2, { tag: 'fl-act', at: '2001-05-10T12:00:00Z' });
    const dis = await seedUsers(1, { tag: 'fl-dis', at: '2001-05-11T12:00:00Z', disabled: true });
    const del = await seedUsers(1, { tag: 'fl-del', at: '2001-05-12T12:00:00Z', deletion: true });
    const goo = await seedUsers(1, { tag: 'fl-goo', at: '2001-05-13T12:00:00Z', google: true });
    const ids = async (qs: string) =>
      ((await s.get(`/users?q=${queryOf('fl')}&${qs}`, cookie)).json().items as { id: string }[])
        .map((i) => i.id)
        .sort();
    expect(await ids('status=disabled')).toEqual(dis.map((u) => u.id));
    expect(await ids('status=pending_deletion')).toEqual(del.map((u) => u.id));
    expect(await ids('provider=google')).toEqual(goo.map((u) => u.id));
    expect(await ids('status=active')).toHaveLength(3); // 2 ativos + o Google
    expect(await ids('status=active&provider=password')).toHaveLength(2);
    expect(await ids('createdFrom=2001-05-11&createdTo=2001-05-12')).toEqual(
      [...dis, ...del].map((u) => u.id).sort(),
    );
    expect(await ids('createdFrom=2001-05-14')).toEqual([]);
    const item = (await s.get(`/users?q=${queryOf('fl-del')}`, cookie)).json().items[0];
    expect(item.status).toBe('pending_deletion');
  });

  it('busca: caracteres especiais sao literais (sem curinga LIKE nem injecao) e UUID exato', async () => {
    const s = await setup();
    const { cookie } = await s.session();
    const [under] = await seedUsers(1, { tag: 'sr', emailSuffix: '_x%y' });
    const [plain] = await seedUsers(1, { tag: 'sr-b', emailSuffix: 'zxzy' });
    const find = async (q: string) =>
      ((await s.get(`/users?q=${encodeURIComponent(q)}`, cookie)).json().items as { id: string }[])
        .map((i) => i.id)
        .sort();
    expect(await find(`${RUN}-sr0_x%y`)).toEqual([under!.id]);
    // `_` e `%` nao funcionam como curinga: 'sr0_x%y' literal nao casa 'sr-b0zxzy'
    expect(await find(`${RUN}-sr-b0_x%y`)).toEqual([]);
    expect(await find(`${RUN}-sr-b0zxzy`)).toEqual([plain!.id]);
    // curingas e aspas: sempre literais; o resultado e exatamente o de strpos() no banco (nunca "todos")
    for (const q of ['%', '_', '%%', '\\', "' OR 1=1 --", '"; DROP TABLE users; --', 'ç', '%_%']) {
      const res = await s.get(`/users?q=${encodeURIComponent(q)}&limit=100`, cookie);
      expect(res.statusCode, q).toBe(200);
      const want = await mig.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM users
          WHERE strpos(lower(email), lower($1)) > 0 OR strpos(lower(display_name), lower($1)) > 0`,
        [q],
      );
      expect(res.json().items.length, q).toBe(Math.min(want.rows[0]!.n, 100));
    }
    expect(await find(under!.id)).toEqual([under!.id]);
    expect(await find(under!.id.toUpperCase())).toEqual([under!.id]);
    // a tabela segue de pe
    const n = await mig.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM users WHERE email LIKE $1`,
      [USER_PATTERN],
    );
    expect(n.rows[0]!.n).toBeGreaterThan(0);
  });

  it('lista mascara e-mail; detalhe mostra completo e audita; lista nao audita', async () => {
    const s = await setup();
    const { cookie } = await s.session();
    const [u] = await seedUsers(1, { tag: 'dt', at: '2001-06-01T00:00:00Z' });
    const list = await s.get(`/users?q=${queryOf('dt')}`, cookie);
    const item = list.json().items[0];
    expect(item.emailMasked).toBe('f***@example.invalid');
    expect(list.body).not.toContain(u!.email);
    expect(await readAudit(s.adminId)).toEqual([]);

    const res = await s.get(`/users/${u!.id}`, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id: u!.id,
      email: u!.email,
      displayName: 'Nome dt0',
      status: 'active',
      hasPassword: true,
      hasGoogle: false,
      xpTotal: 0,
      timezone: 'America/Sao_Paulo',
    });
    const audit = await readAudit(s.adminId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'admin.read',
      result: 'ok',
      target_user_id: u!.id,
    });
    expect(JSON.parse(audit[0]!.details)).toEqual({ scope: 'user_detail' });
    expect(audit[0]!.details).not.toContain('@'); // sem e-mail na auditoria

    const missing = await s.get(`/users/${randomUUID()}`, cookie);
    expect(missing.statusCode).toBe(404);
    expect(await readAudit(s.adminId)).toHaveLength(1); // 404 nao audita
    expect((await s.get('/users/xyz', cookie)).statusCode).toBe(400);
  });

  it('logs de auth e sync: ordem, desempate, cursor, escopo auditado e nada de outro usuario', async () => {
    const s = await setup();
    const { cookie } = await s.session();
    const [a, b] = await seedUsers(2, { tag: 'lg', at: '2001-07-01T00:00:00Z' });
    for (const [u, n] of [
      [a!, 7],
      [b!, 2],
    ] as const) {
      await mig.query(
        `INSERT INTO user_auth_events (user_id, event_type, reason, occurred_at, ip, user_agent, client_kind)
         SELECT $1, 'login_failed', 'bad_password', timestamptz '2001-07-01 10:00:00+00' + (g / 3) * interval '1 second',
                '198.51.100.4', $3, 'web'
           FROM generate_series(1, $2::int) g`,
        [u.id, n, UA],
      );
      await mig.query(
        `INSERT INTO sync_batches (user_id, device_id, accepted, duplicate, rejected, reject_codes, received_at, ip, user_agent, duration_ms, progress_epoch)
         SELECT $1, gen_random_uuid(), g, 0, 1, '{"STALE":1}', timestamptz '2001-07-01 11:00:00+00' + (g / 3) * interval '1 second',
                '198.51.100.5', $3, 40, 2
           FROM generate_series(1, $2::int) g`,
        [u.id, n, UA],
      );
    }
    for (const [path, table, col] of [
      ['auth-events', 'user_auth_events', 'occurred_at'],
      ['sync-batches', 'sync_batches', 'received_at'],
    ] as const) {
      const expected = (
        await mig.query<{ id_text: string }>(
          `SELECT id::text AS id_text FROM ${table} WHERE user_id = $1 ORDER BY ${col} DESC, id DESC`,
          [a!.id],
        )
      ).rows.map((r) => Number(r.id_text));
      const got: number[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i += 1) {
        const res = await s.get(
          `/users/${a!.id}/${path}?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          cookie,
        );
        expect(res.statusCode, path).toBe(200);
        const body = res.json() as { items: { id: number }[]; nextCursor: string | null };
        got.push(...body.items.map((x) => x.id));
        cursor = body.nextCursor;
        if (!cursor) break;
      }
      expect(got, path).toEqual(expected);
      expect(new Set(got).size).toBe(7);
    }
    const sync = (await s.get(`/users/${b!.id}/sync-batches?limit=100`, cookie)).json();
    expect(sync.items).toHaveLength(2);
    expect(sync.items[0]).toMatchObject({
      rejectCodes: { STALE: 1 },
      durationMs: 40,
      progressEpoch: 2,
      ip: '198.51.100.5',
    });
    const scopes = (await readAudit(s.adminId)).map((r) => JSON.parse(r.details).scope as string);
    expect(new Set(scopes)).toEqual(new Set(['auth_events', 'sync_batches']));
    expect((await s.get(`/users/${randomUUID()}/auth-events`, cookie)).statusCode).toBe(404);
    // cursor de log (id numerico) com id de lista (uuid) e vice-versa: 400
    const uuidCursor = Buffer.from(
      JSON.stringify({ t: '2001-01-01T00:00:00.000000Z', i: randomUUID() }),
    ).toString('base64url');
    expect(
      (await s.get(`/users/${a!.id}/auth-events?cursor=${uuidCursor}`, cookie)).statusCode,
    ).toBe(400);
  });

  it('sessoes e resets do usuario: sem token_hash, ordem e escopo auditado', async () => {
    const s = await setup();
    const { cookie } = await s.session();
    const [u] = await seedUsers(1, { tag: 'ss', at: '2001-08-01T00:00:00Z' });
    for (let i = 0; i < 3; i += 1) {
      await mig.query(
        `INSERT INTO sessions (id, user_id, token_hash, client_kind, created_at, expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, 'web', timestamptz '2001-08-01 00:00:00+00' + $4::int * interval '1 minute',
                 now() + interval '1 day', now() + interval '1 day')`,
        [randomUUID(), u!.id, Buffer.alloc(32, i + 1), i],
      );
    }
    await mig.query(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, now(), now())`,
      [randomUUID(), u!.id, randomBytes(32)],
    );
    await mig.query(
      `INSERT INTO progress_resets (user_id, source, event_count, xp_before) VALUES ($1, 'admin', 12, 340)`,
      [u!.id],
    );
    const sess = await s.get(`/users/${u!.id}/sessions?limit=2`, cookie);
    expect(sess.statusCode).toBe(200);
    expect(sess.json().items).toHaveLength(2);
    expect(sess.json().nextCursor).not.toBeNull();
    const rest = await s.get(
      `/users/${u!.id}/sessions?limit=10&cursor=${encodeURIComponent(sess.json().nextCursor)}`,
      cookie,
    );
    expect(rest.json().items).toHaveLength(2);
    expect(sess.body + rest.body).not.toMatch(/token/i);
    const resets = await s.get(`/users/${u!.id}/progress-resets`, cookie);
    expect(resets.json().items[0]).toMatchObject({
      source: 'admin',
      eventCount: 12,
      xpBefore: 340,
      undoneAt: null,
    });
    const scopes = (await readAudit(s.adminId)).map((r) => JSON.parse(r.details).scope as string);
    expect(scopes).toEqual(['sessions', 'sessions', 'progress_resets']);
  });

  it('nenhuma coluna sensivel vaza em nenhuma resposta (hash de senha, google_sub, token, segredo TOTP)', async () => {
    const s = await setup();
    const { cookie } = await s.session();
    const [pw] = await seedUsers(1, { tag: 'lk', at: '2001-09-01T00:00:00Z' });
    const [go] = await seedUsers(1, { tag: 'lk-g', at: '2001-09-02T00:00:00Z', google: true });
    await mig.query(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
       VALUES ($1, $2, $3, now() + interval '1 day', now() + interval '1 day')`,
      [randomUUID(), pw!.id, CANARY_TOKEN],
    );
    await mig.query(
      `INSERT INTO user_auth_events (user_id, event_type, user_agent) VALUES ($1, 'login_ok', $2)`,
      [pw!.id, UA],
    );
    const secretRow = await mig.query<{ b64: string }>(
      `SELECT encode(totp_secret_enc, 'base64') AS b64 FROM admin_accounts WHERE id = $1`,
      [s.adminId],
    );
    const bodies: string[] = [];
    for (const url of [
      `/users?q=${queryOf('lk')}`,
      `/users/${pw!.id}`,
      `/users/${go!.id}`,
      `/users/${pw!.id}/sessions`,
      `/users/${pw!.id}/auth-events`,
      `/users/${pw!.id}/sync-batches`,
      `/users/${pw!.id}/progress-resets`,
      '/metrics/daily?from=2001-09-01&to=2001-09-30',
      '/me',
    ]) {
      const res = await s.get(url, cookie);
      expect(res.statusCode, url).toBe(200);
      bodies.push(res.body);
    }
    const all = bodies.join('\n');
    for (const needle of [
      CANARY_HASH,
      CANARY_GOOGLE,
      CANARY_TOKEN.toString('hex'),
      CANARY_TOKEN.toString('base64'),
      secretRow.rows[0]!.b64,
    ]) {
      expect(all).not.toContain(needle);
    }
    expect(all).not.toMatch(/password_?hash|google_?sub|token_?hash|totp_?secret|recovery|birth/i);
    // bo_admin_get nao audita sucesso; nenhuma recusa no caminho feliz
    expect((await readAudit(s.adminId)).filter((r) => r.action === 'admin.get')).toEqual([]);
  });

  it('acesso negado: sem sessao, sessao expirada/revogada, outra origem e metodos que nao leem', async () => {
    const s = await setup();
    const { cookie, csrf } = await s.session();
    const [u] = await seedUsers(1, { tag: 'dn', at: '2001-10-01T00:00:00Z' });
    const urls = ['/users', `/users/${u!.id}`, `/users/${u!.id}/auth-events`, '/metrics/daily'];
    for (const url of urls) {
      expect((await s.call('GET', url)).statusCode, url).toBe(401);
      expect(
        (await s.call('GET', url, undefined, { cookie: '__Host-cifrai_adm=forjado' })).statusCode,
      ).toBe(401);
      // Host que nao e o do admin = 404 (o app nao enxerga o admin)
      expect(
        (await s.call('GET', url, undefined, { ...cookie, host: 'app.test' })).statusCode,
      ).toBe(404);
    }
    // escrita nas rotas de leitura nao existe, com ou sem CSRF (POST sem Origin: 403 do portao)
    const post = await s.app.inject({
      method: 'POST',
      url: '/admin-api/users',
      headers: { host: HOST, ...cookie },
    });
    expect(post.statusCode).toBe(403);
    for (const method of ['POST', 'DELETE', 'PUT'] as const) {
      const res = await s.app.inject({
        method,
        url: `/admin-api/users/${u!.id}`,
        headers: { host: HOST, origin: ORIGIN, 'x-csrf-token': csrf, ...cookie },
      });
      expect([404, 405], method).toContain(res.statusCode);
    }
    // expirada (idle) e revogada no banco
    await mig.query(
      `UPDATE admin_sessions SET expires_at = now() - interval '1 second' WHERE admin_id = $1`,
      [s.adminId],
    );
    expect((await s.get('/users', cookie)).statusCode).toBe(401);
    const again = await s.session(0);
    expect((await s.get('/users', again.cookie)).statusCode).toBe(200);
    await mig.query(`UPDATE admin_sessions SET revoked_at = now() WHERE admin_id = $1`, [
      s.adminId,
    ]);
    expect((await s.get(`/users/${u!.id}`, again.cookie)).statusCode).toBe(401);
  });

  it('leitura com sessao invalida no banco: recusa auditada `denied` com COMMIT e nenhum dado devolvido', async () => {
    const s = await setup();
    const [u] = await seedUsers(1, { tag: 'rd', at: '2001-10-02T00:00:00Z' });
    const store = createPostgresAdminStore(boDb);
    const ctx = { requestId: 'rid-6b', ip: '203.0.113.9', userAgent: UA };
    const actor = { adminId: s.adminId, sessionId: randomUUID(), ctx };
    for (const r of [
      await store.userDetail(actor, u!.id),
      await store.authEvents(actor, u!.id, { limit: 5 }),
      await store.syncBatches(actor, u!.id, { limit: 5 }),
      await store.userSessions(actor, u!.id, { limit: 5 }),
      await store.progressResets(actor, u!.id, { limit: 5 }),
    ]) {
      expect(r).toEqual({ ok: false, code: 'SESSION_INVALID' });
    }
    const denied = (await readAudit(s.adminId)).filter((r) => r.result === 'denied');
    expect(denied).toHaveLength(5);
    expect(denied.every((r) => r.action === 'admin.read')).toBe(true);
  });

  it('viewer le (leitura nao exige papel owner nem step-up)', async () => {
    const s = await setup();
    await mig.query(`UPDATE admin_accounts SET role = 'viewer' WHERE id = $1`, [s.adminId]);
    const { cookie } = await s.session();
    expect((await s.get('/users?limit=1', cookie)).statusCode).toBe(200);
    expect((await s.get('/me', cookie)).json().admin.role).toBe('viewer');
  });

  it('metricas: agregados por dia UTC, janela e limite de 366 dias', async () => {
    const s = await setup();
    const { cookie } = await s.session();
    const us = [
      ...(await seedUsers(2, { tag: 'mt-a', at: '2001-03-05T03:00:00Z' })),
      ...(await seedUsers(1, { tag: 'mt-b', at: '2001-03-06T23:59:59Z' })),
    ];
    await mig.query(
      `INSERT INTO daily_activity (user_id, local_date, xp, lessons_completed) VALUES
         ($1, '2001-03-05', 30, 2), ($2, '2001-03-05', 10, 1), ($1, '2001-03-07', 5, 1)`,
      [us[0]!.id, us[1]!.id],
    );
    const res = await s.get('/metrics/daily?from=2001-03-04&to=2001-03-08', cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      from: '2001-03-04',
      to: '2001-03-08',
      days: [
        { day: '2001-03-05', signups: 2, activeUsers: 2, xp: 40, lessonsCompleted: 3 },
        { day: '2001-03-06', signups: 1, activeUsers: 0, xp: 0, lessonsCompleted: 0 },
        { day: '2001-03-07', signups: 0, activeUsers: 1, xp: 5, lessonsCompleted: 1 },
      ],
    });
    expect((await s.get('/metrics/daily', cookie)).statusCode).toBe(200);
    expect((await s.get('/metrics/daily?from=2000-01-01&to=2001-03-08', cookie)).statusCode).toBe(
      400,
    );
    expect((await s.get('/metrics/daily?from=2001-03-09&to=2001-03-08', cookie)).statusCode).toBe(
      400,
    );
    expect((await s.get('/metrics/daily?from=2001-02-30', cookie)).statusCode).toBe(400);
    expect((await s.get('/metrics/daily?from=2000-03-08&to=2001-03-08', cookie)).statusCode).toBe(
      200,
    ); // 366 dias exatos
  });

  it('bo_admin_get: /me e step-up seguem funcionando depois de recriar o servico (reinicio da API)', async () => {
    const admin = await createAdmin();
    const first = await boot(admin.store);
    const code = (o: number) => hotp(admin.secret, totpStep(Date.now()) + o);
    const login = await first.call('POST', '/auth/login', {
      email: admin.email,
      password: PASSWORD,
      code: code(-1),
    });
    expect(login.statusCode).toBe(200);
    const c = login.cookies[0]!;
    const cookie = { cookie: `${c.name}=${c.value}` };
    const csrf = login.json().csrfToken as string;
    await first.app.close();
    apps.splice(0);

    // processo novo: nada em memoria; so o banco
    const second = await boot(createPostgresAdminStore(boDb));
    const me = await second.call('GET', '/me', undefined, cookie);
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      admin: { id: admin.adminId, email: admin.email, role: 'owner' },
      stepUp: { active: false },
    });
    const bad = await second.call(
      'POST',
      '/auth/stepup',
      { code: '000000' },
      { ...cookie, 'x-csrf-token': csrf },
    );
    expect(bad.statusCode).toBe(403);
    const ok = await second.call(
      'POST',
      '/auth/stepup',
      { code: code(0) },
      { ...cookie, 'x-csrf-token': csrf },
    );
    expect(ok.statusCode).toBe(200);
    const after = await second.call('GET', '/me', undefined, cookie);
    expect(after.json().stepUp.active).toBe(true);
    expect(after.body).not.toMatch(/totp|secret/i);
  });

  it('bo_admin_get: sessao revogada, expirada ou de outro admin = 401 e auditoria `denied`', async () => {
    const s = await setup();
    const other = await setup();
    const a = await s.session();
    const b = await other.session();
    expect((await s.get('/me', a.cookie)).statusCode).toBe(200);
    const store = createPostgresAdminStore(boDb);
    const ctx = { requestId: 'rid-get', ip: '203.0.113.9', userAgent: UA };
    const sessionOfOther = (
      await mig.query<{ id: string }>(`SELECT id FROM admin_sessions WHERE admin_id = $1`, [
        other.adminId,
      ])
    ).rows[0]!.id;
    expect(await store.getAdmin(s.adminId, sessionOfOther, ctx)).toEqual({
      ok: false,
      code: 'SESSION_INVALID',
    });
    expect(await store.getAdmin(s.adminId, randomUUID(), ctx)).toEqual({
      ok: false,
      code: 'SESSION_INVALID',
    });
    await mig.query(`UPDATE admin_sessions SET revoked_at = now() WHERE admin_id = $1`, [
      s.adminId,
    ]);
    expect((await s.get('/me', a.cookie)).statusCode).toBe(401);
    expect((await other.get('/me', b.cookie)).statusCode).toBe(200);
    const denied = (await readAudit(s.adminId)).filter(
      (r) => r.action === 'admin.get' && r.result === 'denied',
    );
    expect(denied.length).toBeGreaterThanOrEqual(2);
  });
});
