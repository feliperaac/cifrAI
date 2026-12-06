import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { signSignupToken } from '../auth/signup-token.js';
import type { AuthLimits } from '../routes/auth.js';
import { HOST, LOOSE_LIMITS, PASSWORD, newEmail } from './auth-http-suite.js';
import { createGoogleFixture, type GoogleFixture } from './google-fixtures.js';

export interface StoredUser {
  email: string;
  googleSub: string | null;
  passwordHash: string | null;
  /** `YYYY-MM-DD` */
  birthDate: string | null;
  guardianConsentAt: Date | null;
}

export interface GoogleSuiteApp {
  app: FastifyInstance;
  logs: () => string;
  /** SESSION_SECRET usado pelo app (para forjar signupToken expirado). */
  secret: string;
  findUsers: (by: { email?: string; sub?: string }) => Promise<StoredUser[]>;
}

export type MakeGoogleApp = (opts: {
  limits: AuthLimits;
  fixture: GoogleFixture;
  /** false = sem GOOGLE_CLIENT_ID (rotas do Google devem dar 503). */
  googleConfigured: boolean;
}) => Promise<GoogleSuiteApp>;

const SAME_ORIGIN = { host: HOST, origin: `https://${HOST}` };
const YEAR = new Date().getUTCFullYear();

/** Data de nascimento que faz a pessoa ter exatamente `years` anos completos hoje (UTC), mais `extraDays`. */
export function birthDateForAge(years: number, extraDays = 0): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() - extraDays);
  return d.toISOString().slice(0, 10);
}

// Data unica e reconhecivel: se aparecer em resposta ou log, o teste acusa.
const MARKER_BIRTH = `${YEAR - 30}-03-21`;

/** Suite HTTP do ADR-0006: login Google, cadastro em duas etapas e cadastro por e-mail com idade. */
export function defineGoogleHttpSuite(name: string, makeApp: MakeGoogleApp): void {
  describe(name, () => {
    const apps: FastifyInstance[] = [];
    let fixture: GoogleFixture;
    beforeAll(async () => {
      fixture = await createGoogleFixture();
    });
    afterEach(async () => {
      fixture.state.networkDown = false;
      await Promise.all(apps.splice(0).map((a) => a.close()));
    });
    const create = async (
      o: { limits?: AuthLimits; googleConfigured?: boolean } = {},
    ): Promise<GoogleSuiteApp> => {
      const s = await makeApp({
        limits: o.limits ?? LOOSE_LIMITS,
        fixture,
        googleConfigured: o.googleConfigured ?? true,
      });
      apps.push(s.app);
      return s;
    };
    const post = (app: FastifyInstance, url: string, payload: unknown, headers = SAME_ORIGIN) =>
      app.inject({ method: 'POST', url, payload: payload as object, headers: { ...headers } });
    const google = (app: FastifyInstance, credential: string, extra: object = {}) =>
      post(app, '/v1/auth/google', { credential, ...extra });
    const complete = (app: FastifyInstance, signupToken: string, extra: object = {}) =>
      post(app, '/v1/auth/google/complete', {
        signupToken,
        birthDate: MARKER_BIRTH,
        ...extra,
      });
    /** Login Google de um `sub` novo, devolvendo o signupToken. */
    const startSignup = async (
      app: FastifyInstance,
      mint: Parameters<GoogleFixture['mint']>[0],
    ) => {
      const res = await google(app, await fixture.mint(mint));
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe('signup_required');
      return res.json().signupToken as string;
    };

    describe('GET /v1/auth/providers', () => {
      it('devolve o clientId quando configurado e null quando nao', async () => {
        const on = await create();
        const res = await on.app.inject({ method: 'GET', url: '/v1/auth/providers' });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ google: { clientId: fixture.clientId } });
        expect(res.headers['cache-control']).toBe('no-store');
        const off = await create({ googleConfigured: false });
        const res2 = await off.app.inject({ method: 'GET', url: '/v1/auth/providers' });
        expect(res2.json()).toEqual({ google: null });
      });
    });

    describe('sem GOOGLE_CLIENT_ID', () => {
      it('as duas rotas respondem 503 GOOGLE_NOT_CONFIGURED', async () => {
        const { app } = await create({ googleConfigured: false });
        const a = await google(app, 'x.y.z');
        expect(a.statusCode).toBe(503);
        expect(a.json().error.code).toBe('GOOGLE_NOT_CONFIGURED');
        const b = await complete(app, 'x.y');
        expect(b.statusCode).toBe(503);
        expect(b.json().error.code).toBe('GOOGLE_NOT_CONFIGURED');
      });
    });

    describe('POST /v1/auth/google', () => {
      it('sub novo: signup_required, perfil do Google e NADA gravado', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const sub = `g-new-${email}`;
        const res = await google(app, await fixture.mint({ sub, email, name: 'Ana Souza' }));
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body).toMatchObject({
          status: 'signup_required',
          profile: { email, displayName: 'Ana Souza' },
        });
        expect(typeof body.signupToken).toBe('string');
        expect(res.cookies.find((c) => c.name === '__Host-cifrai_sid')).toBeUndefined();
        expect(await findUsers({ email })).toHaveLength(0);
        expect(await findUsers({ sub })).toHaveLength(0);
      });

      it('perfil sem nome vem com displayName null', async () => {
        const { app } = await create();
        const res = await google(app, await fixture.mint({ name: null, email: newEmail() }));
        expect(res.json().profile.displayName).toBeNull();
      });

      it('conta existente entra (200), com cookie e sem birthDate na resposta', async () => {
        const { app, logs } = await create();
        const email = newEmail();
        const sub = `g-ex-${email}`;
        const token = await startSignup(app, { sub, email });
        const done = await complete(app, token);
        expect(done.statusCode).toBe(201);
        const again = await google(app, await fixture.mint({ sub, email }));
        expect(again.statusCode).toBe(200);
        expect(again.json()).toMatchObject({ status: 'authenticated', user: { email } });
        expect(again.cookies.find((c) => c.name === '__Host-cifrai_sid')).toBeDefined();
        expect(JSON.stringify(again.json())).not.toContain(MARKER_BIRTH);
        expect(logs()).not.toContain(MARKER_BIRTH);
      });

      it('entrega por token (APK): sessionToken no corpo e sem cookie', async () => {
        const { app } = await create();
        const email = newEmail();
        const sub = `g-tok-${email}`;
        await complete(app, await startSignup(app, { sub, email }));
        const res = await google(app, await fixture.mint({ sub, email }), { delivery: 'token' });
        expect(res.statusCode).toBe(200);
        expect(typeof res.json().sessionToken).toBe('string');
        expect(res.cookies).toHaveLength(0);
        const me = await app.inject({
          method: 'GET',
          url: '/v1/auth/me',
          headers: { authorization: `Bearer ${res.json().sessionToken as string}` },
        });
        expect(me.statusCode).toBe(200);
      });

      it('e-mail ja usado por conta com senha: 409 EMAIL_TAKEN, sem vinculo e sem conta nova', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const reg = await post(app, '/v1/auth/register', {
          email,
          password: PASSWORD,
          birthDate: birthDateForAge(30),
        });
        expect(reg.statusCode).toBe(201);
        const sub = `g-link-${email}`;
        const res = await google(app, await fixture.mint({ sub, email }));
        expect(res.statusCode).toBe(409);
        expect(res.json().error.code).toBe('EMAIL_TAKEN');
        const users = await findUsers({ email });
        expect(users).toHaveLength(1);
        expect(users[0]!.googleSub).toBeNull();
        expect(await findUsers({ sub })).toHaveLength(0);
      });

      it('conta Google nao entra por senha (credencial invalida)', async () => {
        const { app } = await create();
        const email = newEmail();
        await complete(app, await startSignup(app, { email }));
        const res = await post(app, '/v1/auth/login', { email, password: PASSWORD });
        expect(res.statusCode).toBe(401);
        expect(res.json().error.code).toBe('INVALID_CREDENTIALS');
      });

      it.each([
        ['aud errado', { aud: 'outro-app.apps.googleusercontent.com' }],
        ['iss errado', { iss: 'https://evil.example' }],
        ['token expirado', { exp: Math.floor(Date.now() / 1000) - 3600 }],
        ['email_verified=false', { emailVerified: false }],
        ['email_verified como string "true"', { emailVerified: 'true' }],
        ['assinatura de outra chave', { signWithOtherKey: true }],
      ])('%s: 401 GOOGLE_TOKEN_INVALID e nada gravado', async (_n, mint) => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const res = await google(app, await fixture.mint({ ...mint, email }));
        expect(res.statusCode).toBe(401);
        expect(res.json().error.code).toBe('GOOGLE_TOKEN_INVALID');
        expect(await findUsers({ email })).toHaveLength(0);
      });

      it('lixo no lugar do JWT: 401 GOOGLE_TOKEN_INVALID', async () => {
        const { app } = await create();
        const res = await google(app, 'isto.nao.e-um-jwt');
        expect(res.statusCode).toBe(401);
        expect(res.json().error.code).toBe('GOOGLE_TOKEN_INVALID');
      });

      it('falha de rede ao buscar as chaves: 503 GOOGLE_UNAVAILABLE com Retry-After', async () => {
        const { app } = await create();
        const credential = await fixture.mint({ email: newEmail() });
        fixture.state.networkDown = true;
        const res = await google(app, credential);
        expect(res.statusCode).toBe(503);
        expect(res.json().error.code).toBe('GOOGLE_UNAVAILABLE');
        expect(res.headers['retry-after']).toBe('5');
      });

      it('corpo invalido: 400; origem estranha: 403 CSRF_REJECTED', async () => {
        const { app } = await create();
        expect((await post(app, '/v1/auth/google', {})).statusCode).toBe(400);
        const evil = await post(
          app,
          '/v1/auth/google',
          { credential: 'a.b.c' },
          { host: HOST, origin: 'https://evil.test' },
        );
        expect(evil.statusCode).toBe(403);
        expect(evil.json().error.code).toBe('CSRF_REJECTED');
      });

      it('rate limit por IP: a 3a tentativa com limite 2 e 429', async () => {
        const { app } = await create({
          limits: { ...LOOSE_LIMITS, googlePerIp: { max: 2, windowMs: 60_000 } },
        });
        expect((await google(app, 'a.b.c')).statusCode).toBe(401);
        expect((await google(app, 'a.b.c')).statusCode).toBe(401);
        const third = await google(app, 'a.b.c');
        expect(third.statusCode).toBe(429);
        expect(third.json().error.code).toBe('RATE_LIMITED');
      });
    });

    describe('POST /v1/auth/google/complete', () => {
      it('maior de idade: 201, conta sem senha, nome do Google, sem consentimento e sem birthDate na resposta', async () => {
        const { app, logs, findUsers } = await create();
        const email = newEmail();
        const sub = `g-adult-${email}`;
        const token = await startSignup(app, { sub, email, name: 'Bia Lima' });
        const res = await complete(app, token, { timezone: 'America/Sao_Paulo' });
        expect(res.statusCode).toBe(201);
        expect(res.json()).toMatchObject({
          status: 'authenticated',
          user: { email, displayName: 'Bia Lima', timezone: 'America/Sao_Paulo' },
        });
        expect(res.json().sessionToken).toBeUndefined();
        const cookie = res.cookies.find((c) => c.name === '__Host-cifrai_sid')!;
        expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax' });
        const [stored] = await findUsers({ sub });
        expect(stored).toMatchObject({
          email,
          googleSub: sub,
          passwordHash: null,
          birthDate: MARKER_BIRTH,
          guardianConsentAt: null,
        });
        const me = await app.inject({
          method: 'GET',
          url: '/v1/auth/me',
          cookies: { '__Host-cifrai_sid': cookie.value },
        });
        expect(me.statusCode).toBe(200);
        for (const text of [res.body, me.body, logs()]) expect(text).not.toContain(MARKER_BIRTH);
      });

      it('displayName informado no complete prevalece sobre o do Google', async () => {
        const { app } = await create();
        const token = await startSignup(app, { email: newEmail(), name: 'Nome Google' });
        const res = await complete(app, token, { displayName: '  Apelido  ' });
        expect(res.json().user.displayName).toBe('Apelido');
      });

      it('13 anos sem consentimento: 422 e nada gravado; com consentimento: 201 e consentimento gravado', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const sub = `g-teen-${email}`;
        const token = await startSignup(app, { sub, email });
        const birthDate = birthDateForAge(13);
        const no = await complete(app, token, { birthDate });
        expect(no.statusCode).toBe(422);
        expect(no.json().error.code).toBe('GUARDIAN_CONSENT_REQUIRED');
        const falso = await complete(app, token, { birthDate, guardianConsent: false });
        expect(falso.statusCode).toBe(422);
        expect(await findUsers({ sub })).toHaveLength(0);
        const yes = await complete(app, token, { birthDate, guardianConsent: true });
        expect(yes.statusCode).toBe(201);
        const [stored] = await findUsers({ sub });
        expect(stored!.birthDate).toBe(birthDate);
        expect(Math.abs(Date.now() - stored!.guardianConsentAt!.getTime())).toBeLessThan(60_000);
      });

      it('17 anos exige consentimento; 18 anos completos nao grava consentimento mesmo se enviado', async () => {
        const { app, findUsers } = await create();
        const t17 = await startSignup(app, { email: newEmail() });
        expect((await complete(app, t17, { birthDate: birthDateForAge(17) })).statusCode).toBe(422);
        const email = newEmail();
        const sub = `g-18-${email}`;
        const t18 = await startSignup(app, { sub, email });
        const ok = await complete(app, t18, {
          birthDate: birthDateForAge(18),
          guardianConsent: true,
        });
        expect(ok.statusCode).toBe(201);
        expect((await findUsers({ sub }))[0]!.guardianConsentAt).toBeNull();
      });

      it('12 anos (a um dia dos 13): 403 AGE_NOT_ALLOWED, nenhuma linha em users e data nao gravada', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const sub = `g-kid-${email}`;
        const token = await startSignup(app, { sub, email });
        const birthDate = birthDateForAge(13, -1);
        const res = await complete(app, token, { birthDate, guardianConsent: true });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('AGE_NOT_ALLOWED');
        expect(await findUsers({ email })).toHaveLength(0);
        expect(await findUsers({ sub })).toHaveLength(0);
        expect(res.cookies).toHaveLength(0);
      });

      it('data invalida ou futura: 400 VALIDATION_ERROR', async () => {
        const { app } = await create();
        const token = await startSignup(app, { email: newEmail() });
        for (const birthDate of ['2023-02-29', '31/12/2000', '1899-12-31', '2999-01-01', '']) {
          const res = await complete(app, token, { birthDate });
          expect(res.statusCode, birthDate).toBe(400);
          expect(res.json().error.code).toBe('VALIDATION_ERROR');
        }
      });

      it('signupToken adulterado (payload ou assinatura) ou lixo: 401 SIGNUP_TOKEN_INVALID', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const token = await startSignup(app, { email });
        const [payload, sig] = token.split('.') as [string, string];
        const forgedPayload = Buffer.from(
          JSON.stringify({
            ...JSON.parse(Buffer.from(payload, 'base64url').toString()),
            email: newEmail(),
          }),
        ).toString('base64url');
        const flipped = `${sig.slice(0, -2)}${sig.endsWith('AA') ? 'BB' : 'AA'}`;
        for (const bad of [
          `${forgedPayload}.${sig}`,
          `${payload}.${flipped}`,
          payload,
          'a.b.c',
          `${payload}.`,
        ]) {
          const res = await complete(app, bad);
          expect(res.statusCode, bad).toBe(401);
          expect(res.json().error.code).toBe('SIGNUP_TOKEN_INVALID');
        }
        expect(await findUsers({ email })).toHaveLength(0);
      });

      it('signupToken expirado (11 min) ou assinado com outro segredo: 401', async () => {
        const { app, secret, findUsers } = await create();
        const email = newEmail();
        const claims = { sub: `g-exp-${email}`, email, displayName: null };
        const old = signSignupToken(claims, secret, new Date(Date.now() - 11 * 60 * 1000));
        const other = signSignupToken(claims, `${secret}-outro`, new Date());
        for (const t of [old, other]) {
          const res = await complete(app, t);
          expect(res.statusCode).toBe(401);
          expect(res.json().error.code).toBe('SIGNUP_TOKEN_INVALID');
        }
        const fresh = signSignupToken(claims, secret, new Date(Date.now() - 9 * 60 * 1000));
        expect((await complete(app, fresh)).statusCode).toBe(201);
        expect(await findUsers({ email })).toHaveLength(1);
      });

      it('e-mail cadastrado com senha entre o login e o complete: 409 EMAIL_TAKEN', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const sub = `g-late-${email}`;
        const token = await startSignup(app, { sub, email });
        await post(app, '/v1/auth/register', {
          email,
          password: PASSWORD,
          birthDate: birthDateForAge(30),
        });
        const res = await complete(app, token);
        expect(res.statusCode).toBe(409);
        expect(res.json().error.code).toBe('EMAIL_TAKEN');
        expect(await findUsers({ sub })).toHaveLength(0);
      });

      it('mesmo signupToken usado duas vezes: o segundo e 409 e nao entrega sessao', async () => {
        const { app } = await create();
        const token = await startSignup(app, { email: newEmail() });
        expect((await complete(app, token)).statusCode).toBe(201);
        const again = await complete(app, token);
        expect(again.statusCode).toBe(409);
        expect(again.cookies).toHaveLength(0);
      });

      it('corrida: 4 complete do mesmo sub dao um 201 e tres 409, nunca 500, e uma unica conta', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const sub = `g-race-${email}`;
        const token = await startSignup(app, { sub, email });
        const results = await Promise.all(Array.from({ length: 4 }, () => complete(app, token)));
        expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409]);
        expect(await findUsers({ sub })).toHaveLength(1);
        expect(await findUsers({ email })).toHaveLength(1);
      });

      it('corrida: dois subs com o mesmo e-mail dao um 201 e um 409, e uma unica conta', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const a = await startSignup(app, { sub: `g-a-${email}`, email });
        const b = await startSignup(app, { sub: `g-b-${email}`, email });
        const results = await Promise.all([complete(app, a), complete(app, b)]);
        expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
        expect(await findUsers({ email })).toHaveLength(1);
      });

      it('CSRF e corpo invalido', async () => {
        const { app } = await create();
        const evil = await post(
          app,
          '/v1/auth/google/complete',
          { signupToken: 'a.b', birthDate: MARKER_BIRTH },
          { host: HOST, origin: 'https://evil.test' },
        );
        expect(evil.statusCode).toBe(403);
        expect(evil.json().error.code).toBe('CSRF_REJECTED');
        expect((await post(app, '/v1/auth/google/complete', {})).statusCode).toBe(400);
      });

      it('nem o credential nem o signupToken aparecem nos logs', async () => {
        const { app, logs } = await create();
        const email = newEmail();
        const credential = await fixture.mint({ email });
        const first = await google(app, credential);
        const signupToken = first.json().signupToken as string;
        const bad = await google(app, `${credential}x`);
        expect(bad.statusCode).toBe(401);
        await complete(app, signupToken, { birthDate: birthDateForAge(10) });
        await complete(app, signupToken);
        const text = logs();
        expect(text).toContain('auth.google');
        for (const secret of [
          credential,
          signupToken,
          credential.split('.')[1]!,
          signupToken.split('.')[0]!,
        ]) {
          expect(text).not.toContain(secret);
        }
        expect(text).not.toContain(MARKER_BIRTH);
      });
    });

    describe('cadastro por e-mail com idade', () => {
      const register = (app: FastifyInstance, extra: object) =>
        post(app, '/v1/auth/register', { email: newEmail(), password: PASSWORD, ...extra });

      it('sem birthDate ou com data invalida/futura: 400', async () => {
        const { app } = await create();
        expect((await register(app, {})).statusCode).toBe(400);
        for (const birthDate of ['2023-02-29', 'ontem', '2999-01-01', '1800-01-01']) {
          const res = await register(app, { birthDate });
          expect(res.statusCode, birthDate).toBe(400);
          expect(res.json().error.code).toBe('VALIDATION_ERROR');
        }
      });

      it('menor de 13: 403 AGE_NOT_ALLOWED e nenhuma conta', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const res = await post(app, '/v1/auth/register', {
          email,
          password: PASSWORD,
          birthDate: birthDateForAge(13, -1),
          guardianConsent: true,
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('AGE_NOT_ALLOWED');
        expect(await findUsers({ email })).toHaveLength(0);
      });

      it('13 a 17 anos: 422 sem consentimento; 201 com consentimento gravado; adulto nao grava', async () => {
        const { app, findUsers } = await create();
        const email = newEmail();
        const birthDate = birthDateForAge(16, 40);
        const no = await post(app, '/v1/auth/register', { email, password: PASSWORD, birthDate });
        expect(no.statusCode).toBe(422);
        expect(no.json().error.code).toBe('GUARDIAN_CONSENT_REQUIRED');
        expect(await findUsers({ email })).toHaveLength(0);
        const yes = await post(app, '/v1/auth/register', {
          email,
          password: PASSWORD,
          birthDate,
          guardianConsent: true,
        });
        expect(yes.statusCode).toBe(201);
        expect(JSON.stringify(yes.json())).not.toContain(birthDate);
        const [stored] = await findUsers({ email });
        expect(stored!.birthDate).toBe(birthDate);
        expect(stored!.guardianConsentAt).not.toBeNull();

        const adultEmail = newEmail();
        await post(app, '/v1/auth/register', {
          email: adultEmail,
          password: PASSWORD,
          birthDate: birthDateForAge(40),
          guardianConsent: true,
        });
        expect((await findUsers({ email: adultEmail }))[0]!.guardianConsentAt).toBeNull();
      });
    });
  });
}
