import { deletionErrorKey } from './deletionErrors';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { ApiError } from '../sync/apiClient';
import { progressNoticeStore } from '../sync/progressNotice';
import { snapshotEnvelope } from '../sync/snapshotCache';
import { snapshotOf, syncState } from '../sync/testSupport';
import { USER_ID, authUser, setupRuntime } from './accountTestSupport';
import { accountStore } from './accountStore';
import { restoreSession } from './accountActions';
import { AuthPage } from './AuthPage';
import { DeleteAccountCard } from './DeleteAccountCard';
import { deletionStore, setPendingDeletion } from './deletionStore';
import { DeletionScheduledPage } from './DeletionScheduledPage';

const SCHEDULED = '2026-12-20T15:00:00.000Z';

const renderCard = () =>
  render(
    <MemoryRouter initialEntries={['/perfil']}>
      <Routes>
        <Route path="perfil" element={<DeleteAccountCard />} />
        <Route path="conta/exclusao-agendada" element={<DeletionScheduledPage />} />
      </Routes>
    </MemoryRouter>,
  );

async function signedIn(over: Parameters<typeof setupRuntime>[0] = {}) {
  const ctx = setupRuntime(over);
  await ctx.rt.session.getState().signIn(USER_ID);
  accountStore.setState({ phase: 'ready', user: authUser() });
  return ctx;
}

describe('DeleteAccountCard', () => {
  it('só aparece com conta conectada', async () => {
    setupRuntime();
    renderCard();
    expect(screen.queryByRole('button', { name: t('deletion.open') })).toBeNull();
  });

  it('exige a palavra EXCLUIR, reautentica, limpa o aparelho e mostra a data em Rio Branco', async () => {
    const requestDeletion = vi
      .fn()
      .mockResolvedValue({ status: 'scheduled', scheduledFor: SCHEDULED, immediate: false });
    const { rt } = await signedIn({ requestDeletion });
    renderCard();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: t('deletion.open') }));
    await user.type(screen.getByLabelText(t('deletion.password')), 'minha-senha-123');

    await user.type(screen.getByLabelText(/Digite EXCLUIR/), 'excluir');
    await user.click(screen.getByRole('button', { name: t('deletion.submit') }));
    expect(requestDeletion).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText(/Digite EXCLUIR/));
    await user.type(screen.getByLabelText(/Digite EXCLUIR/), 'EXCLUIR');
    await user.click(screen.getByRole('button', { name: t('deletion.submit') }));

    expect(requestDeletion).toHaveBeenCalledWith({
      confirmation: 'EXCLUIR',
      immediate: false,
      password: 'minha-senha-123',
    });
    // 15:00Z = 10:00 em Rio Branco (UTC-5).
    expect(await screen.findByText(/20 de dezembro de 2026.*10:00/)).toBeInTheDocument();
    expect(rt.session.getState()).toMatchObject({ mode: 'guest', userId: null });
    expect(accountStore.getState().user).toBeNull();
  });

  it('senha errada mostra erro e mantém a conta', async () => {
    const requestDeletion = vi
      .fn()
      .mockRejectedValue(new ApiError(401, 'INVALID_CREDENTIALS', 'texto do servidor'));
    const { rt } = await signedIn({ requestDeletion });
    renderCard();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: t('deletion.open') }));
    await user.type(screen.getByLabelText(t('deletion.password')), 'errada');
    await user.type(screen.getByLabelText(/Digite EXCLUIR/), 'EXCLUIR');
    await user.click(screen.getByRole('button', { name: t('deletion.submit') }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(t('deletion.error.credentials'));
    expect(alert).not.toHaveTextContent('servidor');
    expect(rt.session.getState().mode).toBe('account');
  });
});

describe('deletionErrorKey', () => {
  it.each([
    ['REAUTH_REQUIRED', false, 'deletion.error.reauth'],
    ['INVALID_CREDENTIALS', false, 'deletion.error.credentials'],
    ['INVALID_CREDENTIALS', true, 'deletion.cancel.error.credentials'],
  ] as const)('%s (cancelar=%s) -> %s', (code, cancel, key) => {
    expect(deletionErrorKey(new ApiError(401, code, 'x'), cancel)).toBe(key);
  });
});

describe('exclusão agendada', () => {
  it('login 403 ACCOUNT_PENDING_DELETION mostra a data e cancela com e-mail e senha', async () => {
    const login = vi
      .fn()
      .mockRejectedValue(
        new ApiError(403, 'ACCOUNT_PENDING_DELETION', 'x', null, { scheduledFor: SCHEDULED }),
      );
    const cancelDeletion = vi.fn().mockResolvedValue({ status: 'cancelled' });
    setupRuntime({ login, cancelDeletion });
    render(
      <MemoryRouter>
        <AuthPage flow="login" />
      </MemoryRouter>,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(t('account.field.email')), 'ana@example.invalid');
    await user.type(screen.getByLabelText(/^Senha/), 'violao-no-colo-123');
    await user.click(screen.getByRole('button', { name: t('account.login.submit') }));
    expect(await screen.findByText(/20 de dezembro de 2026.*10:00/)).toBeInTheDocument();

    await user.type(screen.getByLabelText(t('deletion.password')), 'violao-no-colo-123');
    await user.click(screen.getByRole('button', { name: t('deletion.scheduled.cancel') }));
    await waitFor(() =>
      expect(cancelDeletion).toHaveBeenCalledWith({
        email: 'ana@example.invalid',
        password: 'violao-no-colo-123',
      }),
    );
    expect(await screen.findByText(t('deletion.scheduled.cancelled'))).toBeInTheDocument();
    expect(deletionStore.getState().pending).toBeNull();
  });

  it('DELETION_NOT_CANCELLABLE tem mensagem própria', async () => {
    const cancelDeletion = vi
      .fn()
      .mockRejectedValue(new ApiError(409, 'DELETION_NOT_CANCELLABLE', 'x'));
    setupRuntime({ cancelDeletion });
    setPendingDeletion({ email: 'ana@example.invalid', scheduledFor: SCHEDULED });
    render(
      <MemoryRouter initialEntries={['/c']}>
        <Routes>
          <Route path="c" element={<DeletionScheduledPage />} />
        </Routes>
      </MemoryRouter>,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(t('deletion.password')), 'x');
    await user.click(screen.getByRole('button', { name: t('deletion.scheduled.cancel') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      t('deletion.cancel.error.notCancellable'),
    );
  });
});

describe('aviso de progresso reiniciado', () => {
  it('época do servidor maior que a do cache: descarta o cache e avisa', async () => {
    progressNoticeStore.setState({ visible: false });
    const { rt } = setupRuntime({
      me: () => Promise.resolve({ user: authUser(), progressEpoch: 2 }),
    });
    await rt.storage.applySnapshot(
      snapshotEnvelope(snapshotOf({ state: syncState({ progressEpoch: 1 }) }), 0),
      0,
    );
    await restoreSession();
    expect(progressNoticeStore.getState().visible).toBe(true);
  });

  it('mesma época: sem aviso', async () => {
    progressNoticeStore.setState({ visible: false });
    const { rt } = setupRuntime({
      me: () => Promise.resolve({ user: authUser(), progressEpoch: 1 }),
    });
    await rt.storage.applySnapshot(
      snapshotEnvelope(snapshotOf({ state: syncState({ progressEpoch: 1 }) }), 0),
      0,
    );
    await restoreSession();
    expect(progressNoticeStore.getState().visible).toBe(false);
  });
});
