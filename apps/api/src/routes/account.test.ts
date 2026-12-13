// F1-26.5: exclusao de conta pelo titular nas rotas HTTP (stores em memoria; o banco real e a integracao).
import type { FastifyInstance } from 'fastify';
import { AccountExportSchema } from '@cifrai/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountService } from '../account/service.js';
import { buildApp } from '../app.js';
import { createArgon2Hasher } from '../auth/password.js';
import { AuthService } from '../auth/service.js';
import type { Database } from '../db/postgres.js';
import type { AuthLimits } from './auth.js';
import { LOOSE_LIMITS, PASSWORD, collectingStream } from '../test-support/auth-http-suite.js';
import { createMemoryActivityLog } from '../test-support/memory-activity-log.js';
import { createMemoryAuthStore } from '../test-support/memory-auth-store.js';
import { createMemoryProgressStore } from '../test-support/memory-progress-store.js';
import { DEFAULT_ACCOUNT_LIMITS, type AccountLimits } from './account.js';

const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const HOST = 'app.test';
const SAME_ORIGIN = { host: HOST, origin: `https://${HOST}` };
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

async function setup(
  accountLimits: AccountLimits = DEFAULT_ACCOUNT_LIMITS,
  authLimits: AuthLimits = LOOSE_LIMITS,
) {
  const log = collectingStream();
  const mem = createMemoryAuthStore();
  const activity = createMemoryActivityLog();
  const hasher = createArgon2Hasher();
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
      hasher,
      sessionSecret: SECRET,
      activity: activity.log,
    }),
    accountService: new AccountService({
      auth: mem.store,
      store: mem.account,
      hasher,
      activity: activity.log,
    }),
    authLimits,
    accountLimits,
    logStream: log.stream,
  });
  apps.push(app);
  const call = (method: 'POST' | 'DELETE', url: string, payload: object, cookie?: string) =>
    app.inject({
      method,
      url,
      payload,
      headers: SAME_ORIGIN,
      ...(cookie ? { cookies: { '__Host-cifrai_sid': cookie } } : {}),
    });
  const register = async (email: string) => {
    const res = await call('POST', '/v1/auth/register', {
      email,
      password: PASSWORD,
      birthDate: '1990-01-15',
    });
    expect(res.statusCode).toBe(201);
    return { id: res.json().user.id as string, cookie: res.cookies[0]!.value };
  };
  return { app, call, register, logs: log.text, ...mem, ...activity };
}

const EMAIL = 'f1-26-5-a@example.invalid';
const body = (over: object = {}) => ({ confirmation: 'EXCLUIR', password: PASSWORD, ...over });

describe('POST /v1/account/deletion', () => {
  it('sem sessao: 401; sem EXCLUIR: 400; senha errada: 401; nada e agendado', async () => {
    const s = await setup();
    const u = await s.register(EMAIL);
    expect((await s.call('POST', '/v1/account/deletion', body())).statusCode).toBe(401);
    const noWord = await s.call(
      'POST',
      '/v1/account/deletion',
      body({ confirmation: 'excluir' }),
      u.cookie,
    );
    expect(noWord.statusCode).toBe(400);
    expect(noWord.json().error.code).toBe('VALIDATION_ERROR');
    const bad = await s.call(
      'POST',
      '/v1/account/deletion',
      body({ password: 'errada-123456' }),
      u.cookie,
    );
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error.code).toBe('INVALID_CREDENTIALS');
    expect(s.users.get(u.id)!.deletionScheduledFor).toBeNull();
  });

  it('agenda em 7 dias: resposta com a data, cookie limpo, login/me/sync bloqueados com a data', async () => {
    const s = await setup();
    const u = await s.register(EMAIL);
    const res = await s.call('POST', '/v1/account/deletion', body(), u.cookie);
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out).toMatchObject({ status: 'scheduled', immediate: false });
    const days = (Date.parse(out.scheduledFor) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);
    expect(res.cookies.find((c) => c.name === '__Host-cifrai_sid')?.value).toBe('');
    expect(res.headers['cache-control']).toBe('no-store');

    const login = await s.call('POST', '/v1/auth/login', { email: EMAIL, password: PASSWORD });
    expect(login.statusCode).toBe(403);
    expect(login.json().error).toMatchObject({
      code: 'ACCOUNT_PENDING_DELETION',
      details: { scheduledFor: out.scheduledFor },
    });
    const me = await s.app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { host: HOST },
      cookies: { '__Host-cifrai_sid': u.cookie },
    });
    expect(me.statusCode).toBe(401);
    expect(s.authEvents.some((e) => e.type === 'deletion_requested')).toBe(true);
    expect(JSON.stringify(s.authEvents)).not.toContain(EMAIL);
    expect(s.logs()).not.toContain(PASSWORD);
  });

  it('imediata e repeticao: mesma data, sem segundo evento', async () => {
    const s = await setup();
    const u = await s.register(EMAIL);
    const a = await s.call('POST', '/v1/account/deletion', body({ immediate: true }), u.cookie);
    expect(a.statusCode).toBe(200);
    expect(a.json().immediate).toBe(true);
    // a sessao foi revogada: repetir pelo mesmo cookie da 401, sem efeito
    expect((await s.call('POST', '/v1/account/deletion', body(), u.cookie)).statusCode).toBe(401);
    expect(s.authEvents.filter((e) => e.type === 'deletion_requested')).toHaveLength(1);
  });

  it('limite por usuario (5/hora): a sexta tentativa errada da 429', async () => {
    const s = await setup();
    const u = await s.register(EMAIL);
    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const r = await s.call(
        'POST',
        '/v1/account/deletion',
        body({ password: 'errada-123456' }),
        u.cookie,
      );
      codes.push(r.statusCode);
    }
    expect(codes).toEqual([401, 401, 401, 401, 401, 429]);
    expect(s.users.get(u.id)!.deletionScheduledFor).toBeNull();
  });
});

describe('DELETE /v1/account/deletion', () => {
  it('cancela dentro da janela e o login volta; usuario normal intacto', async () => {
    const s = await setup();
    const u = await s.register(EMAIL);
    const other = await s.register('f1-26-5-b@example.invalid');
    await s.call('POST', '/v1/account/deletion', body(), u.cookie);
    const res = await s.call('DELETE', '/v1/account/deletion', {
      email: EMAIL,
      password: PASSWORD,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'cancelled' });
    expect(
      (await s.call('POST', '/v1/auth/login', { email: EMAIL, password: PASSWORD })).statusCode,
    ).toBe(200);
    expect(s.users.get(other.id)!.deletionScheduledFor).toBeNull();
    expect(s.authEvents.some((e) => e.type === 'deletion_cancelled' && e.userId === u.id)).toBe(
      true,
    );
  });

  it('senha errada 401 igual para e-mail inexistente, sem exclusao e imediata: mesma resposta (N5)', async () => {
    const s = await setup();
    const u = await s.register(EMAIL);
    const wrong = await s.call('DELETE', '/v1/account/deletion', {
      email: EMAIL,
      password: 'errada-123456',
    });
    const ghost = await s.call('DELETE', '/v1/account/deletion', {
      email: 'ninguem@example.invalid',
      password: 'errada-123456',
    });
    expect(wrong.statusCode).toBe(401);
    expect(ghost.json()).toEqual(wrong.json());
    const none = await s.call('DELETE', '/v1/account/deletion', {
      email: EMAIL,
      password: PASSWORD,
    });
    // B5: conta sem exclusao pendente responde como prova errada (sem oraculo de credencial valida).
    expect(none.statusCode).toBe(401);
    expect(none.json().error.code).toBe('INVALID_CREDENTIALS');
    await s.call('POST', '/v1/account/deletion', body({ immediate: true }), u.cookie);
    const imm = await s.call('DELETE', '/v1/account/deletion', {
      email: EMAIL,
      password: PASSWORD,
    });
    // N5: credencial certa mas nao cancelavel = exatamente a resposta de credencial invalida
    expect(imm.statusCode).toBe(401);
    expect(imm.json()).toEqual(wrong.json());
    expect(none.json()).toEqual(wrong.json());
  });

  it('corpo invalido 400; falhas por e-mail limitam (429) com o orcamento do LOGIN, compartilhado', async () => {
    const s = await setup(DEFAULT_ACCOUNT_LIMITS, {
      ...LOOSE_LIMITS,
      loginFailuresPerEmail: { max: 2, windowMs: 60_000 },
    });
    await s.register(EMAIL);
    expect((await s.call('DELETE', '/v1/account/deletion', { password: 'x' })).statusCode).toBe(
      400,
    );
    // uma falha no LOGIN ja gasta o mesmo orcamento do cancelamento
    expect(
      (await s.call('POST', '/v1/auth/login', { email: EMAIL, password: 'errada-123456' }))
        .statusCode,
    ).toBe(401);
    const codes: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      codes.push(
        (
          await s.call('DELETE', '/v1/account/deletion', {
            email: EMAIL,
            password: 'errada-123456',
          })
        ).statusCode,
      );
    }
    expect(codes).toEqual([401, 429]);
  });
});

describe('GET /v1/account/export', () => {
  const get = (s: Awaited<ReturnType<typeof setup>>, cookie?: string) =>
    s.app.inject({
      method: 'GET',
      url: '/v1/account/export',
      headers: { host: HOST },
      ...(cookie ? { cookies: { '__Host-cifrai_sid': cookie } } : {}),
    });

  it('sem sessao: 401 no formato unico', async () => {
    const s = await setup();
    const res = await get(s);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBeTruthy();
  });

  it('devolve so os dados do titular, sem hash, token nem dados de outro usuario', async () => {
    const s = await setup();
    const a = await s.register(EMAIL);
    await s.register('f1-26-5-outro@example.invalid');
    const res = await get(s, a.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-disposition']).toContain('attachment');
    const out = AccountExportSchema.parse(res.json());
    expect(out.profile).toMatchObject({
      id: a.id,
      email: EMAIL,
      birthDate: '1990-01-15',
      hasPassword: true,
      hasGoogleLogin: false,
    });
    expect(out.sessions).toHaveLength(1);
    expect(res.body).not.toContain('argon2');
    expect(res.body).not.toContain(a.cookie);
    expect(res.body).not.toContain('outro@example');
    expect(res.body).not.toMatch(/token_?hash|passwordHash|googleSub/i);
  });

  it('audita account_export e inclui authEvents/syncBatches (vazios no fake)', async () => {
    const s = await setup();
    const a = await s.register(EMAIL);
    const out = AccountExportSchema.parse((await get(s, a.cookie)).json());
    expect(out.authEvents).toEqual([]);
    expect(out.syncBatches).toEqual([]);
    expect(s.authEvents.filter((e) => e.type === 'account_export')).toEqual([
      expect.objectContaining({ userId: a.id, clientKind: 'web' }),
    ]);
  });

  it('limite por usuario: a 6a exportacao na hora recebe 429', async () => {
    const s = await setup();
    const a = await s.register(EMAIL);
    for (let i = 0; i < 5; i++) expect((await get(s, a.cookie)).statusCode).toBe(200);
    const res = await get(s, a.cookie);
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('RATE_LIMITED');
  });
});

describe('PATCH /v1/account/profile', () => {
  const patch = (s: Awaited<ReturnType<typeof setup>>, payload: object, cookie?: string) =>
    s.app.inject({
      method: 'PATCH',
      url: '/v1/account/profile',
      payload,
      headers: SAME_ORIGIN,
      ...(cookie ? { cookies: { '__Host-cifrai_sid': cookie } } : {}),
    });

  it('sem sessao: 401; corpo vazio, campo desconhecido ou fuso invalido: 400', async () => {
    const s = await setup();
    const a = await s.register(EMAIL);
    expect((await patch(s, { displayName: 'X' })).statusCode).toBe(401);
    for (const bad of [
      {},
      { email: 'novo@example.invalid' },
      { birthDate: '2000-01-01' },
      { timezone: 'Marte/Olympus' },
      { locale: 'portugues' },
      { displayName: 'x'.repeat(81) },
    ]) {
      const res = await patch(s, bad, a.cookie);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('corrige nome, fuso, idioma e canhoto; ausente nao altera; vazio limpa o nome; /me reflete', async () => {
    const s = await setup();
    const a = await s.register(EMAIL);
    const res = await patch(
      s,
      { displayName: '  Maria  ', timezone: 'America/Sao_Paulo', leftHanded: true },
      a.cookie,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({
      id: a.id,
      displayName: 'Maria',
      timezone: 'America/Sao_Paulo',
      leftHanded: true,
      locale: 'pt-BR',
    });
    const cleared = await patch(s, { displayName: '' }, a.cookie);
    expect(cleared.json().user).toMatchObject({ displayName: null, timezone: 'America/Sao_Paulo' });
    const me = await s.app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      headers: { host: HOST },
      cookies: { '__Host-cifrai_sid': a.cookie },
    });
    expect(me.json().user).toMatchObject({ displayName: null, leftHanded: true });
    expect(s.logs()).not.toContain(EMAIL);
    expect(s.logs()).toContain('account.profile.updated');
    const audited = s.authEvents.filter((e) => e.type === 'profile_update');
    expect(audited).toHaveLength(2);
    expect(audited[0]).toMatchObject({ userId: a.id, clientKind: 'web' });
    expect(JSON.stringify(audited)).not.toContain('Maria');
  });

  it('exige a mesma origem (CSRF)', async () => {
    const s = await setup();
    const a = await s.register(EMAIL);
    const res = await s.app.inject({
      method: 'PATCH',
      url: '/v1/account/profile',
      payload: { leftHanded: true },
      headers: { host: HOST, origin: 'https://evil.test' },
      cookies: { '__Host-cifrai_sid': a.cookie },
    });
    expect(res.statusCode).toBe(403);
  });
});
