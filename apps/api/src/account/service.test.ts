import {
  DeletionCancelRequestSchema,
  DeletionRequestSchema,
  RegisterRequestSchema,
} from '@cifrai/shared';
import { describe, expect, it } from 'vitest';
import type { RequestOrigin } from '../activity/types.js';
import type { PasswordHasher } from '../auth/password.js';
import { AuthService } from '../auth/service.js';
import { createMemoryActivityLog } from '../test-support/memory-activity-log.js';
import { createMemoryAuthStore } from '../test-support/memory-auth-store.js';
import { AccountService } from './service.js';

const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const T0 = new Date('2026-01-01T12:00:00.000Z');
const DAY = 86_400_000;
const ORIGIN: RequestOrigin = { ip: '203.0.113.9', userAgent: 'teste-ua/1.0' };
const PASSWORD = 'violao-no-colo-123';
const EMAIL = 'ana@example.invalid';

function setup() {
  const mem = createMemoryAuthStore();
  const activity = createMemoryActivityLog();
  let now = T0;
  let n = 0;
  const hasher: PasswordHasher = {
    hash: async (p) => `h:${p}`,
    verify: async (h, p) => h === `h:${p}`,
    verifyDummy: async () => {},
  };
  const google = { sub: 'g-1' };
  const verifyCalls: Array<{ maxAgeSeconds?: number } | undefined> = [];
  const googleVerifier = {
    verify: async (c: string, o?: { maxAgeSeconds?: number }) => {
      verifyCalls.push(o);
      return {
        sub: c === 'cred-other' ? 'g-2' : google.sub,
        email: 'gg@example.invalid',
        displayName: null,
      };
    },
  };
  const auth = new AuthService({
    store: mem.store,
    hasher,
    sessionSecret: SECRET,
    activity: activity.log,
    now: () => now,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  });
  const account = new AccountService({
    auth: mem.store,
    store: mem.account,
    hasher,
    googleVerifier,
    activity: activity.log,
    now: () => now,
  });
  return {
    ...mem,
    ...activity,
    verifyCalls,
    auth,
    account,
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
  };
}
type Ctx = ReturnType<typeof setup>;

const register = (s: Ctx) =>
  s.auth.register(
    RegisterRequestSchema.parse({ email: EMAIL, password: PASSWORD, birthDate: '1990-01-15' }),
  );
const del = (over: object = {}) =>
  DeletionRequestSchema.parse({ confirmation: 'EXCLUIR', password: PASSWORD, ...over });
const cancel = (over: object = {}) =>
  DeletionCancelRequestSchema.parse({ email: EMAIL, password: PASSWORD, ...over });

describe('DeletionRequestSchema', () => {
  it('exige a palavra exata e exatamente uma prova', () => {
    const ok = { confirmation: 'EXCLUIR', password: 'x' };
    expect(DeletionRequestSchema.safeParse(ok).success).toBe(true);
    expect(DeletionRequestSchema.parse(ok).immediate).toBe(false);
    for (const bad of [
      { password: 'x' },
      { ...ok, confirmation: 'excluir' },
      { ...ok, confirmation: 'EXCLUIR ' },
      { confirmation: 'EXCLUIR' },
      { ...ok, credential: 'g' },
    ]) {
      expect(DeletionRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('cancelamento por senha exige e-mail; por Google nao', () => {
    expect(DeletionCancelRequestSchema.safeParse({ password: 'x' }).success).toBe(false);
    expect(DeletionCancelRequestSchema.safeParse({ credential: 'g' }).success).toBe(true);
    expect(DeletionCancelRequestSchema.safeParse({ email: EMAIL, password: 'x' }).success).toBe(
      true,
    );
  });
});

describe('AccountService', () => {
  it('senha errada nao agenda nada e nao revoga sessao', async () => {
    const s = setup();
    const issued = await register(s);
    await expect(
      s.account.requestDeletion(issued.user, del({ password: 'errada-123456' }), ORIGIN),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    const u = s.users.get(issued.user.id)!;
    expect(u.deletionScheduledFor).toBeNull();
    expect(u.disabledAt).toBeNull();
    expect([...s.sessions.values()].every((x) => !x.revokedAt)).toBe(true);
    expect(s.authEvents.map((e) => e.type)).toEqual(['register']);
  });

  it('agenda em 7 dias, desativa, revoga sessoes e registra o evento', async () => {
    const s = setup();
    const issued = await register(s);
    const out = await s.account.requestDeletion(issued.user, del(), ORIGIN, 'web');
    expect(out).toEqual({ scheduledFor: new Date(T0.getTime() + 7 * DAY), immediate: false });
    const u = s.users.get(issued.user.id)!;
    expect(u.deletionScheduledFor).toEqual(out.scheduledFor);
    expect(u.disabledAt).toEqual(T0);
    expect([...s.sessions.values()].every((x) => x.revokedAt)).toBe(true);
    expect(s.authEvents.map((e) => e.type)).toEqual(['register', 'deletion_requested']);
    // sessao revogada: 401 (nao revela o estado); o login devolve 403 com a data prevista
    expect(await s.auth.authenticate(issued.token)).toBeNull();
    await expect(
      s.auth.login({ email: EMAIL, password: PASSWORD, delivery: 'cookie' }, undefined, ORIGIN),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'ACCOUNT_PENDING_DELETION',
      details: { scheduledFor: out.scheduledFor.toISOString() },
    });
    expect(s.authEvents.at(-1)).toMatchObject({ type: 'login_failed', reason: 'pending_deletion' });
  });

  it('immediate agenda para agora; repetir e idempotente e nao duplica evento', async () => {
    const s = setup();
    const issued = await register(s);
    const a = await s.account.requestDeletion(issued.user, del({ immediate: true }), ORIGIN);
    expect(a).toEqual({ scheduledFor: T0, immediate: true });
    s.advance(1000);
    const b = await s.account.requestDeletion(issued.user, del(), ORIGIN);
    expect(b.scheduledFor).toEqual(T0);
    expect(s.authEvents.filter((e) => e.type === 'deletion_requested')).toHaveLength(1);
  });

  it('conta so-Google: prova pelo sub; token de outra conta e senha nao servem', async () => {
    const s = setup();
    const issued = await register(s);
    const u = s.users.get(issued.user.id)!;
    u.passwordHash = null;
    u.googleSub = 'g-1';
    await expect(
      s.account.requestDeletion(issued.user, del({ password: PASSWORD }), ORIGIN),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    await expect(
      s.account.requestDeletion(
        issued.user,
        del({ password: undefined, credential: 'cred-other' }),
        ORIGIN,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    const out = await s.account.requestDeletion(
      issued.user,
      del({ password: undefined, credential: 'cred-ok' }),
      ORIGIN,
    );
    expect(out.immediate).toBe(false);
    // M4: a prova do Google na exclusao exige ID token com iat de no maximo 5 min.
    expect(s.verifyCalls.every((o) => o?.maxAgeSeconds === 300)).toBe(true);
    expect(s.verifyCalls.length).toBeGreaterThan(0);
  });

  it('cancelar restaura a conta (login volta); evento deletion_cancelled', async () => {
    const s = setup();
    const issued = await register(s);
    await s.account.requestDeletion(issued.user, del(), ORIGIN);
    s.advance(DAY);
    await s.account.cancelDeletion(cancel(), ORIGIN, 'web');
    const u = s.users.get(issued.user.id)!;
    expect(u.deletionScheduledFor).toBeNull();
    expect(u.disabledAt).toBeNull();
    expect(s.authEvents.at(-1)).toMatchObject({
      type: 'deletion_cancelled',
      userId: issued.user.id,
    });
    await expect(
      s.auth.login({ email: EMAIL, password: PASSWORD, delivery: 'cookie' }),
    ).resolves.toBeTruthy();
  });

  it('cancelar: toda recusa e 401 INVALID_CREDENTIALS identico (B5/N5); motivo interno distingue so o rastro', async () => {
    const s = setup();
    const issued = await register(s);
    await expect(s.account.cancelDeletion(cancel(), ORIGIN)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_CREDENTIALS',
    });
    await s.account.requestDeletion(issued.user, del(), ORIGIN);
    await expect(
      s.account.cancelDeletion(cancel({ password: 'errada-123456' }), ORIGIN),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    await expect(
      s.account.cancelDeletion(cancel({ email: 'outra@example.invalid' }), ORIGIN),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    expect(s.authEvents.filter((e) => e.type === 'login_failed').map((e) => e.reason)).toEqual([
      'deletion_not_pending', // credencial certa, sem exclusao pendente (nao e senha errada)
      'bad_password',
      'unknown_email',
    ]);
    s.advance(7 * DAY);
    const late = await s.account.cancelDeletion(cancel(), ORIGIN).catch((e: unknown) => e);
    const wrong = await s.account
      .cancelDeletion(cancel({ password: 'errada-123456' }), ORIGIN)
      .catch((e: unknown) => e);
    expect(late).toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    expect((late as Error).message).toBe((wrong as Error).message);
  });

  it('imediata nao e cancelavel', async () => {
    const s = setup();
    const issued = await register(s);
    await s.account.requestDeletion(issued.user, del({ immediate: true }), ORIGIN);
    await expect(s.account.cancelDeletion(cancel(), ORIGIN)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_CREDENTIALS',
    });
  });

  it('cancelar nao reativa conta que o suporte ja havia desativado', async () => {
    const s = setup();
    const issued = await register(s);
    const u = s.users.get(issued.user.id)!;
    const adminAt = new Date(T0.getTime() - DAY);
    await s.account.requestDeletion(issued.user, del(), ORIGIN);
    u.disabledAt = adminAt;
    // desativacao anterior a exclusao: o marcador (disabledAt === pedido) nao vale, a conta continua desativada
    await s.account.cancelDeletion(cancel(), ORIGIN);
    expect(u.disabledAt).toEqual(adminAt);
    expect(u.deletionScheduledFor).toBeNull();
  });
});
