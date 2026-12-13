import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { ApiError, NetworkError } from '../sync/apiClient';
import { USER_ID, authUser, setupRuntime } from './accountTestSupport';
import { accountStore } from './accountStore';
import { exportFileName } from './dataActions';
import { MyDataCard } from './MyDataCard';
import { ProfileEditCard } from './ProfileEditCard';

const EXPORT = {
  format: 'cifrai.export.v1' as const,
  exportedAt: '2026-12-13T10:00:00.000Z',
  profile: {
    id: USER_ID,
    email: 'ana@example.invalid',
    displayName: 'Ana',
    birthDate: null,
    guardianConsentAt: null,
    timezone: 'America/Rio_Branco',
    locale: 'pt-BR',
  },
};

async function signedIn(over: Parameters<typeof setupRuntime>[0] = {}) {
  const ctx = setupRuntime(over);
  await ctx.rt.session.getState().signIn(USER_ID);
  accountStore.setState({ phase: 'ready', user: authUser() });
  return ctx;
}

afterEach(() => vi.restoreAllMocks());

describe('exportFileName', () => {
  it('usa a data local com zeros à esquerda', () => {
    expect(exportFileName(new Date(2026, 0, 5))).toBe('cifrai-meus-dados-2026-01-05.json');
  });
});

describe('MyDataCard', () => {
  it('não aparece para convidado', () => {
    setupRuntime();
    render(<MyDataCard />);
    expect(screen.queryByRole('button', { name: t('data.download') })).toBeNull();
  });

  it('baixa o JSON como arquivo e revoga o URL, sem usar localStorage', async () => {
    const exportAccount = vi.fn().mockResolvedValue(EXPORT);
    await signedIn({ exportAccount });
    const create = vi.fn().mockReturnValue('blob:x');
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    render(<MyDataCard />);
    await userEvent.click(await screen.findByRole('button', { name: t('data.download') }));
    expect(await screen.findByRole('status')).toHaveTextContent(t('data.download.done'));
    expect(click).toHaveBeenCalledOnce();
    const blob = create.mock.calls[0]?.[0] as Blob;
    expect(JSON.parse(await blob.text())).toMatchObject({ format: 'cifrai.export.v1' });
    await waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:x'));
    expect(setItem).not.toHaveBeenCalled();
  });

  it.each([
    [new ApiError(401, 'UNAUTHORIZED', 'x'), 'data.error.unauthorized'],
    [new ApiError(429, 'RATE_LIMITED', 'x'), 'data.error.rate'],
    [new NetworkError(), 'data.error.offline'],
    [new ApiError(500, 'INTERNAL', 'x'), 'data.error.exportGeneric'],
  ] as const)('mostra mensagem clara no erro %#', async (err, key) => {
    await signedIn({ exportAccount: vi.fn().mockRejectedValue(err) });
    render(<MyDataCard />);
    await userEvent.click(await screen.findByRole('button', { name: t('data.download') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(t(key));
  });
});

describe('ProfileEditCard', () => {
  const renderCard = () =>
    render(
      <MemoryRouter>
        <ProfileEditCard />
      </MemoryRouter>,
    );

  it('envia só o que mudou e atualiza o usuário no estado', async () => {
    const updateProfile = vi.fn().mockResolvedValue({
      user: authUser({ displayName: 'Ana Maria', leftHanded: true }),
    });
    await signedIn({ updateProfile });
    renderCard();
    const user = userEvent.setup();
    const save = await screen.findByRole('button', { name: t('profileEdit.save') });
    expect(save).toHaveAttribute('aria-disabled', 'true');
    const name = screen.getByLabelText(t('profileEdit.name'));
    await user.clear(name);
    await user.type(name, 'Ana Maria');
    await user.click(screen.getByRole('switch', { name: new RegExp(t('profileEdit.leftHanded')) }));
    await user.click(save);
    expect(await screen.findByRole('status')).toHaveTextContent(t('profileEdit.saved'));
    expect(updateProfile).toHaveBeenCalledWith({ displayName: 'Ana Maria', leftHanded: true });
    expect(accountStore.getState().user?.displayName).toBe('Ana Maria');
  });

  it('nome vazio limpa o nome (null) e o fuso é enviado', async () => {
    const updateProfile = vi.fn().mockResolvedValue({ user: authUser({ displayName: null }) });
    await signedIn({ updateProfile });
    renderCard();
    const user = userEvent.setup();
    await user.clear(await screen.findByLabelText(t('profileEdit.name')));
    await user.selectOptions(screen.getByLabelText(t('profileEdit.timezone')), 'America/Sao_Paulo');
    await user.click(screen.getByRole('button', { name: t('profileEdit.save') }));
    await waitFor(() =>
      expect(updateProfile).toHaveBeenCalledWith({
        displayName: null,
        timezone: 'America/Sao_Paulo',
      }),
    );
  });

  it('valida o tamanho do nome sem chamar a API', async () => {
    const updateProfile = vi.fn();
    await signedIn({ updateProfile });
    renderCard();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(t('profileEdit.name')), 'x'.repeat(78));
    await user.click(screen.getByRole('button', { name: t('profileEdit.save') }));
    expect(await screen.findByText(/no máximo 80/)).toBeInTheDocument();
    expect(updateProfile).not.toHaveBeenCalled();
  });

  it('429 mostra a mensagem e mantém o que foi digitado', async () => {
    await signedIn({
      updateProfile: vi.fn().mockRejectedValue(new ApiError(429, 'RATE_LIMITED', 'x')),
    });
    renderCard();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(t('profileEdit.name')), 'Z');
    await user.click(screen.getByRole('button', { name: t('profileEdit.save') }));
    expect(await screen.findByRole('alert')).toHaveTextContent(t('data.error.rate'));
    expect(screen.getByLabelText(t('profileEdit.name'))).toHaveValue('AnaZ');
  });
});
