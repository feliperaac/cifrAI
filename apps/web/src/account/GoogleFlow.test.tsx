import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../i18n';
import { ApiError } from '../sync/apiClient';
import { authUser, setupRuntime } from './accountTestSupport';
import { AuthPage } from './AuthPage';
import { GIS_SRC, type GisCredentialResponse } from './gis';
import { resetGoogleProvidersCache } from './GoogleButton';
import { GoogleCompletePage } from './GoogleCompletePage';
import { clearGoogleSignup, googleSignupStore } from './googleSignupStore';

const CREDENTIAL = 'eyJ.google-id-token.SECRET';
const SIGNUP_TOKEN = 'signup-token-SECRET';
const authenticated = {
  status: 'authenticated' as const,
  user: authUser(),
  expiresAt: '2026-12-07T00:00:00.000Z',
};
const signupRequired = {
  status: 'signup_required' as const,
  signupToken: SIGNUP_TOKEN,
  profile: { email: 'gil@example.invalid', displayName: 'Gil Google' },
};

function birth(years: number, days = 0): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function installGis() {
  let callback: ((r: GisCredentialResponse) => void) | undefined;
  const initialize = vi.fn((config: { callback: (r: GisCredentialResponse) => void }) => {
    callback = config.callback;
  });
  const renderButton = vi.fn();
  window.google = { accounts: { id: { initialize, renderButton, cancel: vi.fn() } } };
  return {
    initialize,
    renderButton,
    emit: (credential: string) => act(() => callback?.({ credential })),
  };
}

function Probe() {
  const location = useLocation();
  return (
    <output data-testid="url">{`${location.pathname}${location.search}${location.hash}`}</output>
  );
}

function renderApp(initial = '/entrar') {
  render(
    <MemoryRouter initialEntries={[initial]}>
      <Probe />
      <Routes>
        <Route path="entrar" element={<AuthPage flow="login" />} />
        <Route path="cadastro" element={<AuthPage flow="register" />} />
        <Route path="cadastro/google" element={<GoogleCompletePage />} />
        <Route path="/" element={<p>home</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const providersWithGoogle = () => Promise.resolve({ google: { clientId: 'client-123.apps' } });

beforeEach(() => {
  // O botao guarda o resultado de /providers na sessao do SPA: cada caso comeca limpo.
  resetGoogleProvidersCache();
});

afterEach(() => {
  delete window.google;
  clearGoogleSignup();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
});

function expectNoSecretsStored() {
  for (const store of [localStorage, sessionStorage]) {
    const dump = JSON.stringify({ ...store });
    expect(dump).not.toContain('SECRET');
  }
  expect(screen.getByTestId('url').textContent).not.toContain('SECRET');
  expect(window.location.href).not.toContain('SECRET');
}

describe('botão do Google', () => {
  it('fica oculto sem provider e não carrega o script', async () => {
    const providers = vi.fn().mockResolvedValue({ google: null });
    setupRuntime({ providers });
    const append = vi.spyOn(document.head, 'appendChild');
    renderApp('/entrar');
    await waitFor(() => expect(providers).toHaveBeenCalled());
    expect(screen.queryByRole('group', { name: t('account.google.continue') })).toBeNull();
    expect(append).not.toHaveBeenCalled();
    expect(document.querySelector(`script[src="${GIS_SRC}"]`)).toBeNull();
  });

  it('erro em /providers também esconde o botão e e-mail e senha seguem', async () => {
    setupRuntime({ providers: () => Promise.reject(new ApiError(500, 'X', 'x')) });
    renderApp('/entrar');
    await screen.findByLabelText(t('account.field.email'));
    expect(screen.queryByRole('group', { name: t('account.google.continue') })).toBeNull();
  });

  it('com provider: inicializa o GIS (popup) e renderiza o botão pt-BR em /entrar e /cadastro', async () => {
    for (const path of ['/entrar', '/cadastro']) {
      setupRuntime({ providers: providersWithGoogle });
      const gis = installGis();
      renderApp(path);
      await waitFor(() => expect(gis.renderButton).toHaveBeenCalled());
      expect(gis.initialize).toHaveBeenCalledWith(
        expect.objectContaining({ client_id: 'client-123.apps', ux_mode: 'popup' }),
      );
      expect(gis.renderButton.mock.calls[0]?.[1]).toMatchObject({
        locale: 'pt-BR',
        text: 'continue_with',
      });
      const width = (gis.renderButton.mock.calls[0]?.[1] as { width: number }).width;
      expect(width).toBeGreaterThanOrEqual(200);
      expect(width).toBeLessThanOrEqual(400);
      expect(screen.getByRole('group', { name: t('account.google.continue') })).toBeInTheDocument();
      document.body.innerHTML = '';
    }
  });

  it('script bloqueado: mensagem amigável, e-mail e senha continuam', async () => {
    setupRuntime({ providers: providersWithGoogle });
    vi.spyOn(document.head, 'appendChild').mockImplementation((node) => {
      const script = node as HTMLScriptElement;
      expect(script.src).toBe(GIS_SRC);
      queueMicrotask(() => script.onerror?.(new Event('error')));
      return node;
    });
    renderApp('/entrar');
    expect(await screen.findByText(t('account.google.scriptFailed'))).toBeInTheDocument();
    expect(screen.getByLabelText(t('account.field.email'))).toBeEnabled();
    expect(screen.getByRole('button', { name: t('account.login.submit') })).toBeInTheDocument();
  });

  it('offline: explica e não carrega o script', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    setupRuntime({ providers: providersWithGoogle });
    const gis = installGis();
    renderApp('/entrar');
    expect(await screen.findByText(t('account.google.offline'))).toBeInTheDocument();
    expect(gis.initialize).not.toHaveBeenCalled();
  });
});

describe('login com Google', () => {
  it('conta existente: entra pelo mesmo caminho do login e o credential nunca é guardado', async () => {
    const googleLogin = vi.fn().mockResolvedValue(authenticated);
    const { rt } = setupRuntime({ providers: providersWithGoogle, googleLogin });
    const gis = installGis();
    renderApp('/entrar');
    await waitFor(() => expect(gis.initialize).toHaveBeenCalled());
    await gis.emit(CREDENTIAL);
    expect(await screen.findByText('home')).toBeInTheDocument();
    expect(googleLogin).toHaveBeenCalledWith({ credential: CREDENTIAL });
    expect(rt.session.getState()).toMatchObject({ mode: 'account' });
    expectNoSecretsStored();
  });

  it('conta nova: guarda signupToken só em memória e vai para /cadastro/google', async () => {
    const googleLogin = vi.fn().mockResolvedValue(signupRequired);
    setupRuntime({ providers: providersWithGoogle, googleLogin });
    const gis = installGis();
    renderApp('/cadastro');
    await waitFor(() => expect(gis.initialize).toHaveBeenCalled());
    await gis.emit(CREDENTIAL);
    expect(
      await screen.findByRole('heading', { name: t('account.googleComplete.title') }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/cadastro\/google$/);
    expect(googleSignupStore.getState().signup?.signupToken).toBe(SIGNUP_TOKEN);
    expectNoSecretsStored();
  });

  it.each([
    ['GOOGLE_TOKEN_INVALID', 401, 'account.error.googleToken'],
    ['EMAIL_TAKEN', 409, 'account.error.googleEmailTaken'],
    ['GOOGLE_UNAVAILABLE', 503, 'account.error.googleUnavailable'],
    ['GOOGLE_NOT_CONFIGURED', 503, 'account.error.googleNotConfigured'],
    ['RATE_LIMITED', 429, 'account.error.rate'],
  ] as const)('%s mostra a mensagem do catálogo', async (code, status, key) => {
    const googleLogin = vi.fn().mockRejectedValue(new ApiError(status, code, 'texto do servidor'));
    setupRuntime({ providers: providersWithGoogle, googleLogin });
    const gis = installGis();
    renderApp('/entrar');
    await waitFor(() => expect(gis.initialize).toHaveBeenCalled());
    await gis.emit(CREDENTIAL);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(t(key));
    expect(alert).not.toHaveTextContent('servidor');
  });
});

describe('/cadastro/google (completar cadastro)', () => {
  const open = () => {
    googleSignupStore.setState({
      signup: { signupToken: SIGNUP_TOKEN, profile: signupRequired.profile },
    });
    renderApp('/cadastro/google');
  };
  const birthField = () => screen.getByLabelText(t('account.field.birthDate'));
  const submit = () => screen.getByRole('button', { name: t('account.googleComplete.submit') });

  it('sem signupToken em memória (recarregou): volta para /cadastro', async () => {
    setupRuntime();
    renderApp('/cadastro/google');
    expect(
      await screen.findByRole('heading', { name: t('account.register.title') }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/cadastro$/);
  });

  it('mostra e-mail somente leitura e nome preenchido e editável', () => {
    setupRuntime();
    open();
    const email = screen.getByLabelText(t('account.field.googleEmail'));
    expect(email).toHaveValue('gil@example.invalid');
    expect(email).toHaveAttribute('readonly');
    expect(screen.getByLabelText(t('account.field.displayName'))).toHaveValue('Gil Google');
  });

  it('adulto: cria a conta (201) e entra; o token sai da memória', async () => {
    const googleComplete = vi.fn().mockResolvedValue(authenticated);
    const { rt } = setupRuntime({ googleComplete });
    open();
    const user = userEvent.setup();
    const name = screen.getByLabelText(t('account.field.displayName'));
    await user.clear(name);
    await user.type(name, 'Gil G');
    fireEvent.change(birthField(), { target: { value: birth(30) } });
    expect(screen.queryByLabelText(t('account.field.guardian'))).toBeNull();
    await user.click(submit());
    expect(await screen.findByText('home')).toBeInTheDocument();
    expect(googleComplete).toHaveBeenCalledWith({
      signupToken: SIGNUP_TOKEN,
      birthDate: birth(30),
      displayName: 'Gil G',
    });
    expect(rt.session.getState()).toMatchObject({ mode: 'account' });
    expect(googleSignupStore.getState().signup).toBeNull();
    expectNoSecretsStored();
  });

  it('13 a 17 anos: exige a caixa e envia guardianConsent', async () => {
    const googleComplete = vi.fn().mockResolvedValue(authenticated);
    setupRuntime({ googleComplete });
    open();
    const user = userEvent.setup();
    fireEvent.change(birthField(), { target: { value: birth(15) } });
    await user.click(submit());
    expect(googleComplete).not.toHaveBeenCalled();
    const box = screen.getByLabelText(t('account.field.guardian'));
    expect(box).toHaveFocus();
    await user.click(box);
    await user.click(submit());
    expect(await screen.findByText('home')).toBeInTheDocument();
    expect(googleComplete.mock.calls[0]?.[0]).toMatchObject({ guardianConsent: true });
  });

  it('menor de 13: aviso, botão desabilitado e nada é enviado', async () => {
    const googleComplete = vi.fn();
    setupRuntime({ googleComplete });
    open();
    fireEvent.change(birthField(), { target: { value: birth(10) } });
    expect(screen.getByText(t('account.error.underage'))).toBeInTheDocument();
    expect(submit()).toHaveAttribute('aria-disabled', 'true');
    await userEvent.setup().click(submit());
    expect(googleComplete).not.toHaveBeenCalled();
  });

  it('401 SIGNUP_TOKEN_INVALID: volta a /cadastro com aviso e limpa o token', async () => {
    const googleComplete = vi
      .fn()
      .mockRejectedValue(new ApiError(401, 'SIGNUP_TOKEN_INVALID', 'x'));
    setupRuntime({ googleComplete });
    open();
    fireEvent.change(birthField(), { target: { value: birth(30) } });
    await userEvent.setup().click(submit());
    expect(
      await screen.findByRole('heading', { name: t('account.register.title') }),
    ).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(t('account.error.signupExpired'));
    expect(googleSignupStore.getState().signup).toBeNull();
  });

  it.each([
    ['AGE_NOT_ALLOWED', 403, 'account.error.underage'],
    ['GUARDIAN_CONSENT_REQUIRED', 422, 'account.error.guardianRequired'],
    ['EMAIL_TAKEN', 409, 'account.error.googleEmailTaken'],
  ] as const)('o servidor manda: %s', async (code, status, key) => {
    const googleComplete = vi.fn().mockRejectedValue(new ApiError(status, code, 'x'));
    setupRuntime({ googleComplete });
    open();
    fireEvent.change(birthField(), { target: { value: birth(30) } });
    await userEvent.setup().click(submit());
    expect(await screen.findByRole('alert')).toHaveTextContent(t(key));
    expect(googleSignupStore.getState().signup).not.toBeNull();
  });
});

describe('script do Google só nas telas de conta', () => {
  it('só gis.ts conhece a URL e só GoogleButton o importa', () => {
    const sources = import.meta.glob('../**/*.{ts,tsx}', {
      query: '?raw',
      import: 'default',
      eager: true,
    }) as Record<string, string>;
    const withUrl = Object.entries(sources)
      .filter(([, code]) => code.includes('accounts.google.com'))
      .map(([file]) => file)
      .filter((file) => !file.includes('.test.'));
    expect(withUrl.map((f) => f.split('/').pop())).toEqual(['gis.ts']);
    const importers = Object.entries(sources)
      .filter(
        ([file, code]) => !file.includes('.test.') && /from '\.\/gis'|account\/gis'/.test(code),
      )
      .map(([file]) => file);
    expect(importers.map((f) => f.split('/').pop())).toEqual(['GoogleButton.tsx']);
  });
});
