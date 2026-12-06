// Integracao real contra o PostgreSQL (F1-06, ADR-0005). Roda so com RUN_DB_TESTS=1 (ver docs/validacao.md):
//   RUN_DB_TESTS=1 PG_HOST=... PG_PORT=... PG_PASSWORD=... pnpm --filter api exec vitest run src/routes/auth.integration.test.ts
// Usa apenas usuarios f1-06-*@example.invalid e os remove (ON DELETE CASCADE) antes e depois.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { createPostgresDatabase, type Database } from '../db/postgres.js';
import {
  collectingStream,
  defineAuthHttpSuite,
  newEmail,
  PASSWORD,
} from '../test-support/auth-http-suite.js';
import { LOOSE_LIMITS } from '../test-support/auth-http-suite.js';
import { defineGoogleHttpSuite } from '../test-support/google-http-suite.js';

const enabled = process.env.RUN_DB_TESTS === '1';
const PATTERN = 'f1-06-%@example.invalid';

describe.skipIf(!enabled)('rotas /v1/auth (PostgreSQL real)', () => {
  let db: Database;
  let config: ReturnType<typeof loadConfig>;

  const purge = () =>
    db.withTransaction(async (conn) => {
      await conn.query(`DELETE FROM users WHERE email LIKE $1`, [PATTERN]);
    });
  const count = (sql: string, binds: unknown[] = []) =>
    db.withConnection(async (conn) => {
      const r = await conn.query<{ n: number }>(sql, binds);
      return r.rows[0]!.n;
    });

  beforeAll(async () => {
    config = loadConfig(process.env);
    db = createPostgresDatabase(config.postgres);
    await purge();
  });
  afterAll(async () => {
    await purge();
    expect(await count(`SELECT count(*) AS n FROM users WHERE email LIKE $1`, [PATTERN])).toBe(0);
    await db.close();
  });

  const make = async (limits = LOOSE_LIMITS, allowedOrigins: string[] = []) => {
    const log = collectingStream();
    const app = await buildApp({
      config: { ...config, allowedOrigins },
      db,
      authLimits: limits,
      logStream: log.stream,
    });
    return { app, logs: log.text };
  };

  defineAuthHttpSuite('contrato HTTP', ({ limits, allowedOrigins }) =>
    make(limits, allowedOrigins),
  );

  defineGoogleHttpSuite(
    'Google e idade (ADR-0006)',
    async ({ limits, fixture, googleConfigured }) => {
      const log = collectingStream();
      const app = await buildApp({
        config: {
          ...config,
          allowedOrigins: [],
          googleClientId: googleConfigured ? fixture.clientId : undefined,
        },
        db,
        authLimits: limits,
        logStream: log.stream,
        ...(googleConfigured ? { googleVerifier: fixture.verifier } : {}),
      });
      return {
        app,
        logs: log.text,
        secret: config.sessionSecret,
        findUsers: ({ email, sub }) =>
          db.withConnection(async (conn) => {
            const r = await conn.query<{
              email: string;
              google_sub: string | null;
              password_hash: string | null;
              birth_date: string | null;
              guardian_consent_at: Date | null;
            }>(
              `SELECT email, google_sub, password_hash, birth_date, guardian_consent_at
               FROM users
              WHERE ($1::text IS NULL OR email = $1) AND ($2::text IS NULL OR google_sub = $2)
                AND email LIKE $3`,
              [email ?? null, sub ?? null, PATTERN],
            );
            return r.rows.map((u) => ({
              email: u.email,
              googleSub: u.google_sub,
              passwordHash: u.password_hash,
              birthDate: u.birth_date,
              guardianConsentAt: u.guardian_consent_at,
            }));
          }),
      };
    },
  );

  describe('efeitos no banco', () => {
    const headers = { host: 'app.test', origin: 'https://app.test' };

    it('cadastro grava hash argon2id, estado de progresso e so o hash do token', async () => {
      const { app } = await make();
      const email = newEmail();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        headers,
        payload: {
          email,
          password: PASSWORD,
          birthDate: '1990-01-15',
          delivery: 'token',
          timezone: 'America/Sao_Paulo',
        },
      });
      expect(res.statusCode).toBe(201);
      const token = res.json().sessionToken as string;
      const user = await db.withConnection(async (conn) => {
        const r = await conn.query<{ h: string; tz: string; goal: number; state: number }>(
          `SELECT u.password_hash AS h, u.timezone AS tz, p.daily_goal_xp AS goal, p.state_version AS state
             FROM users u JOIN user_progress_state p ON p.user_id = u.id WHERE u.email = $1`,
          [email],
        );
        return r.rows[0]!;
      });
      expect(user.h).toMatch(/^\$argon2id\$/);
      expect(user.h).not.toContain(PASSWORD);
      expect(user.tz).toBe('America/Sao_Paulo');
      expect(user.goal).toBe(20);
      expect(user.state).toBe(0);

      const sess = await db.withConnection(async (conn) => {
        const r = await conn.query<{
          kind: string;
          len: number;
          same: boolean;
          exp: Date;
          cre: Date;
        }>(
          `SELECT s.client_kind AS kind, octet_length(s.token_hash) AS len,
                  s.token_hash = convert_to($2, 'UTF8') AS same,
                  s.expires_at AS exp, s.created_at AS cre
             FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1`,
          [email, token],
        );
        return r.rows[0]!;
      });
      expect(sess.kind).toBe('native');
      expect(sess.len).toBe(32);
      expect(sess.same).toBe(false);
      // ida e volta de timestamptz preserva o instante (UTC): validade ~14 dias a frente
      const days = (sess.exp.getTime() - sess.cre.getTime()) / 86_400_000;
      expect(days).toBeCloseTo(14, 3);
      expect(Math.abs(Date.now() - sess.cre.getTime())).toBeLessThan(60_000);
    });

    it('e-mail repetido nao deixa sessao nem estado orfaos (transacao unica)', async () => {
      const { app } = await make();
      const email = newEmail();
      const body = { email, password: PASSWORD, birthDate: '1990-01-15' };
      await app.inject({ method: 'POST', url: '/v1/auth/register', headers, payload: body });
      const sessionsOfEmail = () =>
        count(
          `SELECT count(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1`,
          [email],
        );
      expect(await sessionsOfEmail()).toBe(1);
      const dup = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        headers,
        payload: body,
      });
      expect(dup.statusCode).toBe(409);
      expect(dup.json().error.code).toBe('EMAIL_TAKEN');
      expect(await sessionsOfEmail()).toBe(1);
      expect(
        await count(
          `SELECT count(*) AS n FROM user_progress_state p JOIN users u ON u.id = p.user_id WHERE u.email = $1`,
          [email],
        ),
      ).toBe(1);
    });

    it('cadastros simultaneos do mesmo e-mail: um 201 e os demais 409, nunca 500', async () => {
      const { app } = await make();
      const email = newEmail();
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          app.inject({
            method: 'POST',
            url: '/v1/auth/register',
            headers,
            payload: { email, password: PASSWORD, birthDate: '1990-01-15' },
          }),
        ),
      );
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409]);
      expect(await count(`SELECT count(*) AS n FROM users WHERE email = $1`, [email])).toBe(1);
    });

    it('NUL (U+0000) em campo de texto: 400, nunca 500 (o Postgres recusaria com 22021)', async () => {
      const { app } = await make();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        headers,
        payload: {
          email: newEmail(),
          password: PASSWORD,
          birthDate: '1990-01-15',
          displayName: 'Ana\u0000Maria',
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    });

    it('sessao expirada no banco e rejeitada; login limpa sessoes mortas do usuario', async () => {
      const { app } = await make();
      const email = newEmail();
      const reg = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        headers,
        payload: { email, password: PASSWORD, birthDate: '1990-01-15', delivery: 'token' },
      });
      const bearer = { authorization: `Bearer ${reg.json().sessionToken as string}` };
      expect(
        (await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer })).statusCode,
      ).toBe(200);
      await db.withTransaction(async (conn) => {
        await conn.query(
          `UPDATE sessions SET expires_at = expires_at - INTERVAL '30 days'
            WHERE user_id = (SELECT id FROM users WHERE email = $1)`,
          [email],
        );
      });
      expect(
        (await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer })).statusCode,
      ).toBe(401);
      const sessionsOf = () =>
        count(
          `SELECT count(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = $1`,
          [email],
        );
      expect(await sessionsOf()).toBe(1);
      const login = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        headers,
        payload: { email, password: PASSWORD, delivery: 'token' },
      });
      expect(login.statusCode).toBe(200);
      expect(await sessionsOf()).toBe(1);
    });

    it('conta so-Google (sem senha): login por senha falha com a mesma resposta de credencial invalida', async () => {
      const { app } = await make();
      const email = newEmail();
      await db.withTransaction(async (conn) => {
        await conn.query(
          `INSERT INTO users (email, google_sub, birth_date) VALUES ($1, $2, '2010-05-20')`,
          [email, `sub-${email}`],
        );
      });
      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/login',
        headers,
        payload: { email, password: PASSWORD },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('INVALID_CREDENTIALS');
    });

    it('logout marca revoked_at e o token deixa de valer', async () => {
      const { app } = await make();
      const email = newEmail();
      const reg = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        headers,
        payload: { email, password: PASSWORD, birthDate: '1990-01-15', delivery: 'token' },
      });
      const bearer = { authorization: `Bearer ${reg.json().sessionToken as string}` };
      await app.inject({ method: 'POST', url: '/v1/auth/logout', headers: bearer });
      expect(
        await count(
          `SELECT count(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE u.email = $1 AND s.revoked_at IS NOT NULL`,
          [email],
        ),
      ).toBe(1);
      expect(
        (await app.inject({ method: 'GET', url: '/v1/auth/me', headers: bearer })).statusCode,
      ).toBe(401);
    });
  });
});
