import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { getSyncRuntime } from '../sync/runtime';
import { addLesson } from '../sync/testSupport';
import { USER_ID, authUser, setupRuntime } from './accountTestSupport';
import { accountStore } from './accountStore';
import { AccountCard } from './AccountCard';

const renderCard = () =>
  render(
    <MemoryRouter>
      <AccountCard />
    </MemoryRouter>,
  );

describe('AccountCard', () => {
  it('convidado: links para cadastro e entrada', async () => {
    setupRuntime();
    accountStore.setState({ phase: 'ready' });
    await getSyncRuntime().session.getState().load();
    renderCard();
    expect(screen.getByRole('link', { name: t('account.registerLink') })).toHaveAttribute(
      'href',
      '/cadastro',
    );
    expect(screen.getByRole('link', { name: t('account.signInLink') })).toHaveAttribute(
      'href',
      '/entrar',
    );
  });

  it('displayName é texto, nunca HTML', async () => {
    const { rt } = setupRuntime();
    await rt.session.getState().signIn(USER_ID);
    await act(() => rt.engine.refreshCounts());
    accountStore.setState({
      phase: 'ready',
      user: authUser({ displayName: '<img src=x onerror=alert(1)>' }),
    });
    const { container } = renderCard();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText(/<img src=x onerror=alert\(1\)>/)).toBeInTheDocument();
  });

  it('sessão expirada: convida a entrar de novo', async () => {
    const { rt } = setupRuntime();
    await rt.session.getState().signIn(USER_ID);
    await rt.session.getState().markExpired();
    await act(() => rt.engine.refreshCounts());
    accountStore.setState({ phase: 'ready' });
    renderCard();
    expect(screen.getByText(t('account.expiredHint'))).toBeInTheDocument();
  });

  it('logout com pendência pede confirmação; "Sair e descartar" conclui', async () => {
    const logoutApi = vi.fn().mockResolvedValue(undefined);
    const { rt } = setupRuntime({
      logout: logoutApi,
      sync: () => Promise.reject(new Error('offline')),
    });
    await rt.session.getState().signIn(USER_ID);
    await addLesson(rt.storage, 'account');
    await act(() => rt.engine.refreshCounts());
    accountStore.setState({ phase: 'ready', user: authUser() });
    renderCard();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: t('account.logout') }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('1 registros');
    expect(logoutApi).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: t('account.logout.pending.discard') }));
    await waitFor(() => expect(logoutApi).toHaveBeenCalledOnce());
    expect(await screen.findByRole('link', { name: t('account.registerLink') })).toBeVisible();
    expect(rt.session.getState().mode).toBe('guest');
  });
});
