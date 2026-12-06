import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { ApiError } from '../sync/apiClient';
import { authUser, setupRuntime } from './accountTestSupport';
import { AuthPage } from './AuthPage';

const session = { user: authUser(), expiresAt: '2026-11-29T15:00:00.000Z' };

/** Data de nascimento de quem completa `years` anos hoje, deslocada em `days` dias (UTC, como o servidor). */
function birth(years: number, days = 0): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function renderRegister() {
  render(
    <MemoryRouter initialEntries={['/cadastro']}>
      <Routes>
        <Route path="cadastro" element={<AuthPage flow="register" />} />
        <Route path="/" element={<p>home</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const birthField = () => screen.getByLabelText(t('account.field.birthDate'));
const submitButton = () => screen.getByRole('button', { name: t('account.register.submit') });
const consentBox = () => screen.queryByLabelText(t('account.field.guardian'));

async function fillBasics() {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText(t('account.field.email')), 'ana@example.invalid');
  await user.type(screen.getByLabelText(/^Senha/), 'violao-no-colo-123');
  return user;
}

describe('cadastro por e-mail: data de nascimento e idade', () => {
  it('campo de data acessível: rótulo, dica, max = hoje', () => {
    setupRuntime();
    renderRegister();
    expect(birthField()).toHaveAttribute('type', 'date');
    expect(birthField()).toHaveAttribute('max', new Date().toISOString().slice(0, 10));
    expect(birthField()).toHaveAccessibleDescription(t('account.field.birthDateHint'));
  });

  it('erro "informe a data" some ao digitar a data (e não esconde o aviso de menor)', async () => {
    setupRuntime();
    renderRegister();
    const user = await fillBasics();
    await user.click(submitButton());
    expect(screen.getByText(t('account.error.birthRequired'))).toBeInTheDocument();
    fireEvent.change(birthField(), { target: { value: birth(9) } });
    expect(screen.queryByText(t('account.error.birthRequired'))).not.toBeInTheDocument();
    expect(screen.getByText(t('account.error.underage'))).toBeInTheDocument();
    fireEvent.change(birthField(), { target: { value: birth(15) } });
    expect(screen.queryByText(t('account.error.birthRequired'))).not.toBeInTheDocument();
    expect(screen.queryByText(t('account.error.underage'))).not.toBeInTheDocument();
  });

  it('12 anos: mensagem clara, botão desabilitado e nada é enviado', async () => {
    const register = vi.fn();
    setupRuntime({ register });
    renderRegister();
    const user = await fillBasics();
    fireEvent.change(birthField(), { target: { value: birth(13, 1) } });
    expect(screen.getByText(t('account.error.underage'))).toBeInTheDocument();
    expect(birthField()).toHaveAccessibleDescription(
      new RegExp(t('account.error.underage').slice(0, 20)),
    );
    expect(submitButton()).toHaveAttribute('aria-disabled', 'true');
    await user.click(submitButton());
    expect(register).not.toHaveBeenCalled();
    expect(consentBox()).toBeNull();
  });

  it('13 anos: pede a autorização do responsável e a envia', async () => {
    const register = vi.fn().mockResolvedValue(session);
    setupRuntime({ register });
    renderRegister();
    const user = await fillBasics();
    fireEvent.change(birthField(), { target: { value: birth(13) } });
    expect(consentBox()).toBeInTheDocument();

    await user.click(submitButton());
    expect(register).not.toHaveBeenCalled();
    expect(screen.getByText(t('account.error.guardianRequired'))).toBeInTheDocument();
    expect(consentBox()).toHaveFocus();
    expect(consentBox()).toHaveAttribute('aria-invalid', 'true');

    await user.click(consentBox()!);
    await user.click(submitButton());
    expect(await screen.findByText('home')).toBeInTheDocument();
    expect(register).toHaveBeenCalledWith({
      email: 'ana@example.invalid',
      password: 'violao-no-colo-123',
      birthDate: birth(13),
      guardianConsent: true,
    });
  });

  it('17 anos ainda pede; 18 anos não mostra a caixa nem envia guardianConsent', async () => {
    const register = vi.fn().mockResolvedValue(session);
    setupRuntime({ register });
    renderRegister();
    const user = await fillBasics();
    fireEvent.change(birthField(), { target: { value: birth(18, 1) } });
    expect(consentBox()).toBeInTheDocument();
    fireEvent.change(birthField(), { target: { value: birth(18) } });
    expect(consentBox()).toBeNull();
    await user.click(submitButton());
    expect(await screen.findByText('home')).toBeInTheDocument();
    expect(register.mock.calls[0]?.[0]).not.toHaveProperty('guardianConsent');
  });

  it('data futura e data ausente são barradas no cliente, com foco no primeiro erro', async () => {
    const register = vi.fn();
    setupRuntime({ register });
    renderRegister();
    const user = await fillBasics();
    await user.click(submitButton());
    expect(screen.getByText(t('account.error.birthRequired'))).toBeInTheDocument();
    expect(birthField()).toHaveFocus();

    const tomorrow = new Date(Date.now() + 36 * 3600 * 1000).toISOString().slice(0, 10);
    fireEvent.change(birthField(), { target: { value: tomorrow } });
    await user.click(submitButton());
    expect(screen.getByText(t('account.error.birthFuture'))).toBeInTheDocument();
    expect(register).not.toHaveBeenCalled();
  });

  it('o servidor é a autoridade: 403 e 422 viram mensagens do catálogo', async () => {
    const register = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(403, 'AGE_NOT_ALLOWED', 'texto do servidor'))
      .mockRejectedValueOnce(new ApiError(422, 'GUARDIAN_CONSENT_REQUIRED', 'texto do servidor'));
    setupRuntime({ register });
    renderRegister();
    const user = await fillBasics();
    fireEvent.change(birthField(), { target: { value: birth(30) } });
    await user.click(submitButton());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(t('account.error.underage'));
    expect(alert).not.toHaveTextContent('servidor');
    await user.click(submitButton());
    expect(await screen.findByText(t('account.error.guardianRequired'))).toBeInTheDocument();
  });
});
