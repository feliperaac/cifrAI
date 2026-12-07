import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, NetworkError } from '../sync/apiClient';
import { addLesson } from '../sync/testSupport';
import { USER_ID, authUser, setupRuntime } from './accountTestSupport';
import { accountStore } from './accountStore';
import { completeAuth, logout, restoreSession } from './accountActions';

const unauthorized = () => new ApiError(401, 'UNAUTHORIZED', 'x');

describe('restoreSession', () => {
  beforeEach(() => vi.useRealTimers());

  it('200: liga a conta e guarda o usuário', async () => {
    const { rt } = setupRuntime({
      me: () => Promise.resolve({ user: authUser(), progressEpoch: 0 }),
    });
    await restoreSession();
    expect(rt.session.getState()).toMatchObject({ mode: 'account', userId: USER_ID });
    expect(accountStore.getState()).toMatchObject({ phase: 'ready', user: { id: USER_ID } });
  });

  it('offline NÃO desloga: o modo da conta e o outbox continuam', async () => {
    const { rt } = setupRuntime({
      me: () => Promise.reject(new NetworkError()),
      sync: () => Promise.reject(new NetworkError()),
    });
    await rt.session.getState().signIn(USER_ID);
    await addLesson(rt.storage, 'account');
    await restoreSession();
    expect(rt.session.getState().mode).toBe('account');
    expect((await rt.storage.counts()).account).toBe(1);
    expect(accountStore.getState().phase).toBe('ready');
  });

  it('erro 5xx também não desloga', async () => {
    const { rt } = setupRuntime({
      me: () => Promise.reject(new ApiError(503, 'DB_UNAVAILABLE', 'x')),
    });
    await rt.session.getState().signIn(USER_ID);
    await restoreSession();
    expect(rt.session.getState().mode).toBe('account');
  });

  it('401 com conta local: marca expirada e preserva o outbox', async () => {
    const { rt } = setupRuntime({
      me: () => Promise.reject(unauthorized()),
      sync: () => Promise.reject(new NetworkError()),
    });
    await rt.session.getState().signIn(USER_ID);
    await addLesson(rt.storage, 'account');
    await restoreSession();
    expect(rt.session.getState().mode).toBe('expired');
    expect((await rt.storage.counts()).account).toBe(1);
  });

  it.each(['ACCOUNT_DISABLED', 'ACCOUNT_PENDING_DELETION'])(
    '403 %s com conta local: marca expirada e preserva o outbox',
    async (code) => {
      const { rt } = setupRuntime({
        me: () => Promise.reject(new ApiError(403, code, 'x')),
        sync: () => Promise.reject(new NetworkError()),
      });
      await rt.session.getState().signIn(USER_ID);
      await addLesson(rt.storage, 'account');
      await restoreSession();
      expect(rt.session.getState().mode).toBe('expired');
      expect((await rt.storage.counts()).account).toBe(1);
    },
  );

  it('401 de convidado: segue convidado', async () => {
    const { rt } = setupRuntime({ me: () => Promise.reject(unauthorized()) });
    await restoreSession();
    expect(rt.session.getState().mode).toBe('guest');
    expect(accountStore.getState().phase).toBe('ready');
  });
});

describe('completeAuth', () => {
  it('informa quantos eventos de convidado esperam o claim', async () => {
    const { rt } = setupRuntime();
    await addLesson(rt.storage, 'guest');
    await addLesson(rt.storage, 'guest');
    expect(await completeAuth(authUser())).toMatchObject({ kind: 'done', guestPending: 2 });
  });

  it('outro usuário com eventos pendentes: não entra', async () => {
    const { rt } = setupRuntime({ sync: () => Promise.reject(new NetworkError()) });
    await rt.session.getState().signIn('99999999-4f50-4162-8374-95a6b7c8d9e0');
    await addLesson(rt.storage, 'account');
    expect(await completeAuth(authUser())).toEqual({
      kind: 'other-account-pending',
      pending: 1,
    });
  });
});

describe('logout', () => {
  it('com pendência não envia nada ao servidor e pede confirmação', async () => {
    const logoutSpy = vi.fn(() => Promise.resolve());
    const { rt } = setupRuntime({
      logout: logoutSpy,
      sync: () => Promise.reject(new NetworkError()),
    });
    await rt.session.getState().signIn(USER_ID);
    await addLesson(rt.storage, 'account');
    expect(await logout()).toEqual({ kind: 'pending', pending: 1 });
    expect(logoutSpy).not.toHaveBeenCalled();
    expect(rt.session.getState().mode).toBe('account');
  });

  it('sem rede para o servidor: não apaga nada localmente', async () => {
    const { rt } = setupRuntime({ logout: () => Promise.reject(new NetworkError()) });
    await rt.session.getState().signIn(USER_ID);
    await addLesson(rt.storage, 'guest');
    expect(await logout()).toEqual({ kind: 'offline' });
    expect(rt.session.getState().mode).toBe('account');
    expect((await rt.storage.counts()).guest).toBe(1);
  });

  it('confirmado: encerra no servidor, apaga tudo e gera identidade nova', async () => {
    const logoutSpy = vi.fn(() => Promise.resolve());
    const { rt } = setupRuntime({ logout: logoutSpy });
    await rt.session.getState().signIn(USER_ID);
    accountStore.setState({ phase: 'ready', user: authUser() });
    await addLesson(rt.storage, 'account');
    await addLesson(rt.storage, 'guest');
    const before = await rt.storage.identity();
    expect(await logout({ discardPending: true })).toEqual({ kind: 'done' });
    expect(logoutSpy).toHaveBeenCalledOnce();
    expect(rt.session.getState()).toMatchObject({ mode: 'guest', userId: null });
    expect(await rt.storage.counts()).toMatchObject({ guest: 0, account: 0 });
    const after = await rt.storage.identity();
    expect(after.guestId).not.toBe(before.guestId);
    expect(after.deviceId).not.toBe(before.deviceId);
    expect(accountStore.getState().user).toBeNull();
  });

  it('sem pendência sai direto', async () => {
    const { rt } = setupRuntime();
    await rt.session.getState().signIn(USER_ID);
    expect(await logout()).toEqual({ kind: 'done' });
  });
});
