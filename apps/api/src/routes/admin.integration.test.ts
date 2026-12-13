// F1-26.6 (fatia A) contra o PostgreSQL real: autenticacao do admin (CLI de bootstrap, login com senha + TOTP/recovery,
// sessao, step-up, logout) pelo papel cifrai_backoffice, e privilegios negativos dos dois papeis. Roda so com RUN_DB_TESTS=1 E
// PG_MIG_PASSWORD e PG_BACKOFFICE_PASSWORD (so existem no Postgres efemero de `pnpm validate --db`). Usa so e-mails
// f1-26-6-*@example.invalid; admin_audit_log e append-only e fica (so em banco efemero).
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

const EMAIL_PATTERN = 'f1-26-6-%@example.invalid';
const ORIGIN = 'https://admin.test';
const HOST = 'admin.test';
const PASSWORD = 'violao-no-colo-do-admin-123';
const UA = 'f1-26-6-test';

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

describe.skipIf(!enabled)('admin: autenticacao e privilegios (PostgreSQL real)', () => {
  let appDb: Database;
  let boDb: Database;
  let opsDb: Database;
  let mig: pg.Client;
  let config: ReturnType<typeof loadConfig>;
  const apps: FastifyInstance[] = [];
  const totpKey = randomBytes(32);

  const purge = async () => {
    await mig.query(`DELETE FROM admin_accounts WHERE email LIKE $1`, [EMAIL_PATTERN]);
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

  /** Cria um admin pelo proprio CLI (runBootstrap), com argon2 e banco reais; devolve o segredo TOTP e os recovery codes. */
  async function createAdmin() {
    const email = `f1-26-6-${randomUUID().slice(0, 12)}@example.invalid`;
    const store = createPostgresAdminStore(boDb);
    const printed: string[] = [];
    let codes: string[] = [];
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
    expect(r.ok).toBe(true);
    const text = printed.join('\n');
    const secret = base32Decode(/chave:\s+([A-Z2-7]+)/.exec(text)![1]!);
    const recovery = [...text.matchAll(/^ {2}([A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})$/gm)].map(
      (m) => m[1]!,
    );
    expect(recovery).toHaveLength(10);
    if (!r.ok) throw new Error('bootstrap falhou');
    const adminId = r.adminId;
    return { email, adminId, secret, recovery, store };
  }

  async function setup() {
    const admin = await createAdmin();
    const app = await buildApp({
      config: { ...config, allowedOrigins: [] },
      db: appDb,
      silent: true,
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
        remoteAddress: '203.0.113.7',
      });
    /** Passo relativo ao relogio real; o anti-replay exige passos crescentes por admin (-1, 0, +1 numa mesma conta). */
    const code = (offset: number) => hotp(admin.secret, totpStep(Date.now()) + offset);
    const login = (over: Partial<{ password: string; code: string }> = {}) =>
      call('POST', '/auth/login', {
        email: admin.email,
        password: PASSWORD,
        code: code(-1),
        ...over,
      });
    const session = async () => {
      const res = await login();
      expect(res.statusCode).toBe(200);
      const c = res.cookies[0]!;
      return {
        cookie: { cookie: `${c.name}=${c.value}` },
        csrf: res.json().csrfToken as string,
        res,
      };
    };
    return { ...admin, app, call, code, login, session };
  }

  const auditFor = (adminId: string) =>
    mig
      .query<{ action: string; result: string; details: string }>(
        `SELECT action, result, details FROM admin_audit_log WHERE admin_id = $1 ORDER BY chain_seq`,
        [adminId],
      )
      .then((r) => r.rows);

  it('bootstrap -> login -> /me -> logout, com cookie estrito e auditoria no banco', async () => {
    const s = await setup();
    const { cookie, csrf, res } = await s.session();
    const c = res.cookies[0]!;
    expect(c).toMatchObject({
      name: '__Host-cifrai_adm',
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/',
    });
    expect(res.headers['x-robots-tag']).toBe('noindex, nofollow');

    const me = await s.call('GET', '/me', undefined, cookie);
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      admin: { id: s.adminId, email: s.email, role: 'owner' },
      stepUp: { active: false, until: null },
    });
    const sess = await mig.query<{ n: number; ip: string }>(
      `SELECT count(*)::int AS n, host(max(ip)) AS ip FROM admin_sessions WHERE admin_id = $1 AND revoked_at IS NULL`,
      [s.adminId],
    );
    expect(sess.rows[0]).toEqual({ n: 1, ip: '203.0.113.7' });
    // o token puro nunca vai ao banco: so o HMAC de 32 bytes
    const stored = await mig.query<{ token_hash: Buffer }>(
      `SELECT token_hash FROM admin_sessions WHERE admin_id = $1`,
      [s.adminId],
    );
    expect(stored.rows[0]!.token_hash).toHaveLength(32);
    expect(stored.rows[0]!.token_hash.toString('utf8')).not.toContain(c.value);

    const out = await s.call('POST', '/auth/logout', undefined, {
      ...cookie,
      'x-csrf-token': csrf,
    });
    expect(out.statusCode).toBe(204);
    expect((await s.call('GET', '/me', undefined, cookie)).statusCode).toBe(401);
    const revoked = await mig.query(
      `SELECT 1 FROM admin_sessions WHERE admin_id = $1 AND revoked_at IS NOT NULL`,
      [s.adminId],
    );
    expect(revoked.rowCount).toBe(1);
    expect((await auditFor(s.adminId)).map((a) => a.action)).toEqual([
      'admin.account_create',
      'admin.account_activate',
      'admin.login',
      'admin.logout',
    ]);
  });

  it('segredo TOTP em repouso cifrado e codigos de recuperacao so como hash argon2id', async () => {
    const s = await setup();
    const row = await mig.query<{ enc: Buffer; hashes: string[] }>(
      `SELECT totp_secret_enc AS enc, recovery_code_hashes AS hashes FROM admin_accounts WHERE id = $1`,
      [s.adminId],
    );
    expect(row.rows[0]!.enc.includes(s.secret)).toBe(false);
    expect(row.rows[0]!.hashes).toHaveLength(10);
    for (const h of row.rows[0]!.hashes) expect(h.startsWith('$argon2id$')).toBe(true);
    for (const code of s.recovery) {
      expect(row.rows[0]!.hashes.some((h) => h.includes(code.replace(/-/g, '')))).toBe(false);
    }
  });

  it('recusas de login: 401 generico e auditoria `denied` com COMMIT (persiste)', async () => {
    const s = await setup();
    const bad = await s.login({ password: 'senha-errada-qualquer-123' });
    const badCode = await s.login({ code: '000000' });
    const unknown = await s.call('POST', '/auth/login', {
      email: 'f1-26-6-ninguem@example.invalid',
      password: PASSWORD,
      code: '123456',
    });
    expect([bad.statusCode, badCode.statusCode, unknown.statusCode]).toEqual([401, 401, 401]);
    expect(bad.json()).toEqual(unknown.json());
    expect(badCode.json()).toEqual(unknown.json());
    const rows = (await auditFor(s.adminId)).filter((a) => a.action === 'admin.login_failed');
    expect(rows.map((r) => [r.result, JSON.parse(r.details).outcome])).toEqual([
      ['denied', 'bad_password'],
      ['denied', 'bad_totp'],
    ]);
    // nunca grava o e-mail digitado nem a senha
    const all = await mig.query(
      `SELECT 1 FROM admin_audit_log WHERE details LIKE $1 OR details LIKE $2`,
      [`%${s.email}%`, '%senha-errada%'],
    );
    expect(all.rowCount).toBe(0);
  });

  it('anti-replay no banco: o mesmo codigo TOTP nao abre uma segunda sessao', async () => {
    const s = await setup();
    const c = s.code(-1);
    expect((await s.login({ code: c })).statusCode).toBe(200);
    expect((await s.login({ code: c })).statusCode).toBe(401);
    // passo mais novo (atual) ainda passa
    expect((await s.login({ code: s.code(0) })).statusCode).toBe(200);
  });

  it('recovery code (argon2 real): uso unico, o hash sai da lista', async () => {
    const s = await setup();
    const first = await s.login({ code: s.recovery[0]!.toLowerCase() });
    expect(first.statusCode).toBe(200);
    expect((await s.login({ code: s.recovery[0]! })).statusCode).toBe(401);
    expect((await s.login({ code: s.recovery[1]! })).statusCode).toBe(200);
    const left = await mig.query<{ n: number }>(
      `SELECT cardinality(recovery_code_hashes) AS n FROM admin_accounts WHERE id = $1`,
      [s.adminId],
    );
    expect(left.rows[0]!.n).toBe(8);
    const used = (await auditFor(s.adminId)).filter((a) => a.action === 'admin.recovery_code_used');
    expect(used).toHaveLength(2);
  });

  it('sessao: expira ociosa (15 min) e absoluta (8 h) no banco; atividade renova a janela ociosa', async () => {
    const s = await setup();
    const a = await s.session();
    expect((await s.call('GET', '/me', undefined, a.cookie)).statusCode).toBe(200);
    // a janela ociosa foi renovada para ~15 min a frente
    const w = await mig.query<{ mins: number }>(
      `SELECT extract(epoch FROM (expires_at - now()))::int / 60 AS mins FROM admin_sessions WHERE admin_id = $1`,
      [s.adminId],
    );
    expect(w.rows[0]!.mins).toBeGreaterThanOrEqual(14);
    expect(w.rows[0]!.mins).toBeLessThanOrEqual(15);
    const abs = await mig.query<{ hours: number }>(
      `SELECT round(extract(epoch FROM (absolute_expires_at - created_at)) / 3600)::int AS hours FROM admin_sessions WHERE admin_id = $1`,
      [s.adminId],
    );
    expect(abs.rows[0]!.hours).toBe(8);

    await mig.query(
      `UPDATE admin_sessions SET expires_at = now() - interval '1 second' WHERE admin_id = $1`,
      [s.adminId],
    );
    expect((await s.call('GET', '/me', undefined, a.cookie)).statusCode).toBe(401);

    // o passo -1 ja foi consumido: nova sessao com o passo atual
    const second = await s.login({ code: s.code(0) });
    expect(second.statusCode).toBe(200);
    const b = { cookie: { cookie: `${second.cookies[0]!.name}=${second.cookies[0]!.value}` } };
    expect((await s.call('GET', '/me', undefined, b.cookie)).statusCode).toBe(200);
    await mig.query(
      `UPDATE admin_sessions SET absolute_expires_at = created_at WHERE admin_id = $1 AND revoked_at IS NULL`,
      [s.adminId],
    );
    expect((await s.call('GET', '/me', undefined, b.cookie)).statusCode).toBe(401);
  });

  it('step-up: TOTP novo carimba stepup_at; recusa auditada `denied` persiste; carimbo > 5 min = inativo', async () => {
    const s = await setup();
    const a = await s.session(); // passo -1
    const h = { ...a.cookie, 'x-csrf-token': a.csrf };
    const bad = await s.call('POST', '/auth/stepup', { code: '000000' }, h);
    expect(bad.statusCode).toBe(403);
    expect(bad.json().error.code).toBe('INVALID_CODE');
    const replay = await s.call('POST', '/auth/stepup', { code: s.code(-1) }, h);
    expect(replay.statusCode).toBe(403); // passo do login ja consumido
    const ok = await s.call('POST', '/auth/stepup', { code: s.code(0) }, h);
    expect(ok.statusCode).toBe(200);
    const me = await s.call('GET', '/me', undefined, a.cookie);
    expect(me.json().stepUp.active).toBe(true);
    expect(
      (await auditFor(s.adminId)).filter((x) => x.action === 'admin.stepup').map((x) => x.result),
    ).toEqual(['denied', 'denied', 'ok']);
    await mig.query(
      `UPDATE admin_sessions SET stepup_at = now() - interval '6 minutes' WHERE admin_id = $1`,
      [s.adminId],
    );
    expect((await s.call('GET', '/me', undefined, a.cookie)).json().stepUp).toEqual({
      active: false,
      until: null,
    });
  });

  it('o pool do admin e o papel cifrai_backoffice (nunca o cifrai_app)', async () => {
    const who = await createPostgresAdminStore(boDb).currentUser();
    expect(who).toBe('cifrai_backoffice');
    const app = await appDb.withConnection((c) =>
      c.query<{ u: string }>('SELECT current_user::text AS u'),
    );
    expect(app.rows[0]!.u).toBe('cifrai_app');
  });

  describe('privilegios negativos', () => {
    const sqlstate = async (db: Database, sql: string, params: unknown[] = []) => {
      try {
        await db.withConnection((c) => c.query(sql, params));
        return 'ok';
      } catch (err) {
        return (err as { code?: string }).code ?? 'sem-codigo';
      }
    };

    it('cifrai_app nao alcanca tabelas admin nem funcoes bo_*', async () => {
      for (const sql of [
        'SELECT id FROM cifrai.admin_accounts LIMIT 1',
        'SELECT id FROM cifrai.admin_sessions LIMIT 1',
        'SELECT id FROM cifrai.admin_audit_log LIMIT 1',
        `UPDATE cifrai.admin_accounts SET disabled_at = now() WHERE false`,
        `INSERT INTO cifrai.admin_audit_log (action, result) VALUES ('x', 'ok')`,
        `SELECT cifrai.bo_login_lookup('a@b.c')`,
        `SELECT cifrai.bo_session_validate(decode(repeat('00', 32), 'hex'))`,
        'SELECT id FROM cifrai.admin_v_users LIMIT 1',
      ]) {
        expect(await sqlstate(appDb, sql), sql).toBe('42501');
      }
    });

    it('cifrai_backoffice nao le tabelas base nem colunas sensiveis, nem faz DML direto', async () => {
      for (const sql of [
        'SELECT password_hash FROM cifrai.users LIMIT 1',
        'SELECT email FROM cifrai.users LIMIT 1',
        'SELECT token_hash FROM cifrai.sessions LIMIT 1',
        'SELECT id FROM cifrai.progress_events LIMIT 1',
        'SELECT password_hash FROM cifrai.admin_accounts LIMIT 1',
        'SELECT token_hash FROM cifrai.admin_sessions LIMIT 1',
        'SELECT id FROM cifrai.admin_audit_log LIMIT 1',
        `UPDATE cifrai.users SET disabled_at = now() WHERE false`,
        `DELETE FROM cifrai.users WHERE false`,
        `INSERT INTO cifrai.admin_audit_log (action, result) VALUES ('x', 'ok')`,
        `UPDATE cifrai.admin_accounts SET role = 'owner' WHERE false`,
        `UPDATE cifrai.admin_sessions SET revoked_at = now() WHERE false`,
        `SELECT cifrai.sync_get_reset_state('00000000-0000-4000-8000-000000000000')`,
        'SELECT cifrai.int_actor_error(NULL, NULL, false)',
      ]) {
        expect(await sqlstate(boDb, sql), sql).toBe('42501');
      }
      // as views sanitizadas nao expõem os campos secretos (a coluna nem existe)
      for (const col of ['password_hash', 'google_sub', 'token_hash', 'birth_date']) {
        expect(await sqlstate(boDb, `SELECT ${col} FROM cifrai.admin_v_users LIMIT 1`), col).toBe(
          '42703',
        );
      }
    });

    it('cifrai_backoffice alcanca so as views admin_v_* e as funcoes bo_*', async () => {
      expect(await sqlstate(boDb, 'SELECT id FROM cifrai.admin_v_users LIMIT 1')).toBe('ok');
      expect(
        await sqlstate(boDb, `SELECT cifrai.bo_login_lookup('f1-26-6-nada@example.invalid')`),
      ).toBe('ok');
    });
  });
});
