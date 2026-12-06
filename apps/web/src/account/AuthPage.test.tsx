import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { ApiError, NetworkError } from '../sync/apiClient';
import { addLesson } from '../sync/testSupport';
import { USER_ID, authUser, setupRuntime } from './accountTestSupport';
import { AuthPage } from './AuthPage';

const session = (user = authUser()) => ({ user, expiresAt: '2026-11-29T15:00:00.000Z' });

const renderAuth = (flow: 'login' | 'register') =>
  render(
    <MemoryRouter initialEntries={[flow === 'login' ? '/entrar' : '/cadastro']}>
      <Routes>
        <Route path="entrar" element={<AuthPage flow="login" />} />
        <Route path="cadastro" element={<AuthPage flow="register" />} />
        <Route path="/" element={<p>home</p>} />
      </Routes>
    </MemoryRouter>,
  );

async function fill(email: string, password: string) {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText(t('account.field.email')), email);
  await user.type(screen.getByLabelText(/^Senha/), password);
  return user;
}

const setBirth = (value: string) =>
  fireEvent.change(screen.getByLabelText(t('account.field.birthDate')), { target: { value } });

describe('AuthPage login', () => {
  it('valida no cliente sem chamar a API', async () => {
    const login = vi.fn();
    setupRuntime({ login });
    renderAuth('login');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: t('account.login.submit') }));
    expect(screen.getByText(t('account.error.email'))).toBeInTheDocument();
    expect(screen.getByText(t('account.error.passwordRequired'))).toBeInTheDocument();
    expect(screen.getByLabelText(t('account.field.email'))).toHaveAttribute('aria-invalid', 'true');
    expect(login).not.toHaveBeenCalled();
  });

  it('entra, liga a sessão e vai para o início (sem claim sem eventos)', async () => {
    const login = vi.fn().mockResolvedValue(session());
    const { rt } = setupRuntime({ login });
    renderAuth('login');
    const user = await fill('Ana@Example.invalid', 'violao-no-colo-123');
    await user.click(screen.getByRole('button', { name: t('account.login.submit') }));
    expect(await screen.findByText('home')).toBeInTheDocument();
    expect(login).toHaveBeenCalledWith({
      email: 'Ana@Example.invalid',
      password: 'violao-no-colo-123',
    });
    expect(rt.session.getState()).toMatchObject({ mode: 'account', userId: USER_ID });
  });

  it('e-mail inexistente e senha errada mostram a MESMA mensagem (anti-enumeração)', async () => {
    const login = vi
      .fn()
      .mockRejectedValue(new ApiError(401, 'INVALID_CREDENTIALS', 'texto do servidor'));
    setupRuntime({ login });
    renderAuth('login');
    const user = await fill('ana@example.invalid', 'qualquer');
    await user.click(screen.getByRole('button', { name: t('account.login.submit') }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(t('account.error.credentials'));
    expect(alert).not.toHaveTextContent('servidor');
  });

  it('sem rede e limite de tentativas têm mensagens próprias', async () => {
    const login = vi
      .fn()
      .mockRejectedValueOnce(new NetworkError())
      .mockRejectedValueOnce(new ApiError(429, 'RATE_LIMITED', 'x'));
    setupRuntime({ login });
    renderAuth('login');
    const user = await fill('ana@example.invalid', 'qualquer');
    await user.click(screen.getByRole('button', { name: t('account.login.submit') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(t('account.error.offline'));
    await user.click(screen.getByRole('button', { name: t('account.login.submit') }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(t('account.error.rate')),
    );
  });

  it('com progresso de convidado, pergunta e "Levar" envia com claim e continua', async () => {
    const login = vi.fn().mockResolvedValue(session());
    const { rt, api } = setupRuntime({ login });
    await addLesson(rt.storage, 'guest');
    renderAuth('login');
    const user = await fill('ana@example.invalid', 'violao-no-colo-123');
    await user.click(screen.getByRole('button', { name: t('account.login.submit') }));
    expect(await screen.findByRole('heading', { name: t('claim.title') })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: t('claim.take') }));
    expect(await screen.findByText(t('claim.done'))).toBeInTheDocument();
    expect(api.syncCalls.some((c) => c.guestClaim !== undefined)).toBe(true);
    expect((await rt.storage.counts()).guest).toBe(0);
    await user.click(screen.getByRole('button', { name: t('claim.continue') }));
    expect(await screen.findByText('home')).toBeInTheDocument();
  });

  it('"Descartar" apaga o outbox do convidado sem enviar nada', async () => {
    const login = vi.fn().mockResolvedValue(session());
    const { rt, api } = setupRuntime({ login });
    await addLesson(rt.storage, 'guest');
    renderAuth('login');
    const user = await fill('ana@example.invalid', 'violao-no-colo-123');
    await user.click(screen.getByRole('button', { name: t('account.login.submit') }));
    await user.click(await screen.findByRole('button', { name: t('claim.discard') }));
    expect(await screen.findByText(t('claim.discarded'))).toBeInTheDocument();
    expect((await rt.storage.counts()).guest).toBe(0);
    expect(api.syncCalls.every((c) => c.guestClaim === undefined)).toBe(true);
  });

  it('outbox pendente de outra conta: avisa; cancelar encerra a sessão do servidor', async () => {
    const login = vi.fn().mockResolvedValue(session());
    const logout = vi.fn().mockResolvedValue(undefined);
    const { rt } = setupRuntime({
      login,
      logout,
      sync: () => Promise.reject(new NetworkError()),
    });
    await rt.session.getState().signIn('99999999-4f50-4162-8374-95a6b7c8d9e0');
    await addLesson(rt.storage, 'account');
    renderAuth('login');
    const user = await fill('ana@example.invalid', 'violao-no-colo-123');
    await user.click(screen.getByRole('button', { name: t('account.login.submit') }));
    expect(await screen.findByRole('alert')).toHaveTextContent('1 registros de outra conta');
    await user.click(screen.getByRole('button', { name: t('account.otherPending.cancel') }));
    await waitFor(() => expect(logout).toHaveBeenCalled());
    expect((await rt.storage.counts()).account).toBe(1);
  });
});

describe('AuthPage cadastro', () => {
  it('senha curta é barrada no cliente', async () => {
    const register = vi.fn();
    setupRuntime({ register });
    renderAuth('register');
    const user = await fill('ana@example.invalid', 'curta');
    await user.click(screen.getByRole('button', { name: t('account.register.submit') }));
    expect(screen.getByText(t('account.error.passwordShort'))).toBeInTheDocument();
    expect(register).not.toHaveBeenCalled();
  });

  it('envia displayName só se preenchido e cria a conta', async () => {
    const register = vi.fn().mockResolvedValue(session());
    setupRuntime({ register });
    renderAuth('register');
    const user = await fill('ana@example.invalid', 'violao-no-colo-123');
    setBirth('1990-05-10');
    await user.type(screen.getByLabelText(t('account.field.displayName')), '  Ana  ');
    await user.click(screen.getByRole('button', { name: t('account.register.submit') }));
    expect(await screen.findByText('home')).toBeInTheDocument();
    expect(register).toHaveBeenCalledWith({
      email: 'ana@example.invalid',
      password: 'violao-no-colo-123',
      birthDate: '1990-05-10',
      displayName: 'Ana',
    });
  });

  it('e-mail já usado e senha fraca têm mensagens neutras do catálogo', async () => {
    const register = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(409, 'EMAIL_TAKEN', 'x'))
      .mockRejectedValueOnce(new ApiError(400, 'WEAK_PASSWORD', 'x'));
    setupRuntime({ register });
    renderAuth('register');
    const user = await fill('ana@example.invalid', 'violao-no-colo-123');
    setBirth('1990-05-10');
    await user.click(screen.getByRole('button', { name: t('account.register.submit') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(t('account.error.registerFailed'));
    await user.click(screen.getByRole('button', { name: t('account.register.submit') }));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(t('account.error.weak')),
    );
  });

  it('alterna a visibilidade da senha por botão acessível', async () => {
    setupRuntime();
    renderAuth('register');
    const user = userEvent.setup();
    const input = screen.getByLabelText(t('account.field.passwordNew'));
    expect(input).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: t('account.show') }));
    expect(input).toHaveAttribute('type', 'text');
  });
});
