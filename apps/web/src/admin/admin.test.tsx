import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACTIONS } from './actions';
import { ActionDialog } from './ActionDialog';
import AdminApp from './AdminApp';
import { createAdminSession, setAdminSession } from './adminSession';
import {
  USER_UUID,
  apiError,
  headerOf,
  json,
  meBody,
  readySession,
  userDetail,
} from './adminTestSupport';
import { fillDays, rangeOf } from './metricsData';
import { ta } from './messages';
import { UserDetailPage } from './UserDetailPage';
import { Route, Routes } from 'react-router-dom';

afterEach(() => setAdminSession(null));

const renderApp = (path = '/') =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <AdminApp />
    </MemoryRouter>,
  );

describe('login do admin', () => {
  it('sem sessão mostra o login; erro de credenciais não distingue o campo', async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      void init;
      return Promise.resolve(
        url.endsWith('/me') ? apiError(401, 'UNAUTHORIZED') : apiError(401, 'INVALID_CREDENTIALS'),
      );
    });
    setAdminSession(createAdminSession({ fetchImpl: fetchMock as unknown as typeof fetch }));
    renderApp();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(ta('admin.login.email')), 'op@example.invalid');
    await user.type(screen.getByLabelText(ta('admin.login.password')), 'senha-longa-123');
    await user.type(screen.getByLabelText(ta('admin.login.code')), '123456');
    await user.click(screen.getByRole('button', { name: ta('admin.login.submit') }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(ta('admin.error.credentials'));
    expect(alert).not.toHaveTextContent('servidor');
    const loginCall = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/auth/login'));
    expect((loginCall?.[1] as RequestInit).credentials).toBe('include');
  });

  it('429 mostra o tempo de espera do Retry-After', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith('/me')
        ? apiError(401, 'UNAUTHORIZED')
        : apiError(429, 'RATE_LIMITED', { 'retry-after': '42' }),
    );
    setAdminSession(createAdminSession({ fetchImpl: fetchMock as unknown as typeof fetch }));
    renderApp();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(ta('admin.login.email')), 'op@example.invalid');
    await user.type(screen.getByLabelText(ta('admin.login.password')), 'x');
    await user.type(screen.getByLabelText(ta('admin.login.code')), '123456');
    await user.click(screen.getByRole('button', { name: ta('admin.login.submit') }));
    expect(await screen.findByRole('alert')).toHaveTextContent('42 s');
  });

  it('login ok entra no painel e mostra o relógio de inatividade; nada vai para localStorage', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/auth/login')) {
        const me = meBody();
        return json({
          csrfToken: me.csrfToken,
          idleExpiresAt: me.session.idleExpiresAt,
          absoluteExpiresAt: me.session.absoluteExpiresAt,
        });
      }
      if (url.endsWith('/me')) {
        return fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/auth/login'))
          ? json(meBody())
          : apiError(401, 'UNAUTHORIZED');
      }
      return json({ items: [], nextCursor: null });
    });
    setAdminSession(createAdminSession({ fetchImpl: fetchMock as unknown as typeof fetch }));
    renderApp();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText(ta('admin.login.email')), 'op@example.invalid');
    await user.type(screen.getByLabelText(ta('admin.login.password')), 'senha-longa-123');
    await user.type(screen.getByLabelText(ta('admin.login.code')), '123456');
    await user.click(screen.getByRole('button', { name: ta('admin.login.submit') }));
    expect(await screen.findByText(/Sessão expira por inatividade em 1[45]:/)).toBeInTheDocument();
    expect(await screen.findByText(ta('admin.users.empty'))).toBeInTheDocument();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });
});

describe('usuários', () => {
  it('lista com cursor: "carregar mais" envia o cursor e acrescenta itens', async () => {
    const item = (n: number) => ({
      id: `0b1c2d3e-4f50-4162-8374-95a6b7c8d9e${n}`,
      emailMasked: `u${n}***@example.invalid`,
      status: 'active',
      hasPassword: true,
      hasGoogle: false,
      createdAt: '2026-11-15T15:00:00.000Z',
      xpTotal: 10,
      streakCurrent: 1,
    });
    const urls: string[] = [];
    await readySession((url) => {
      urls.push(url);
      return url.includes('cursor=abc')
        ? json({ items: [item(2)], nextCursor: null })
        : json({ items: [item(1)], nextCursor: 'abc' });
    });
    renderApp('/usuarios');
    expect(await screen.findByText('u1***@example.invalid')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: ta('admin.loadMore') }));
    expect(await screen.findByText('u2***@example.invalid')).toBeInTheDocument();
    expect(urls.some((u) => u.includes('cursor=abc'))).toBe(true);
    expect(screen.queryByRole('button', { name: ta('admin.loadMore') })).toBeNull();
  });

  it('erro mostra alerta com "tentar de novo"', async () => {
    await readySession(() => apiError(500, 'INTERNAL'));
    renderApp('/usuarios');
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('button', { name: ta('admin.retry') })).toBeInTheDocument();
  });
});

const detailHandler =
  (extra?: (url: string, init: RequestInit) => Response | undefined) =>
  (url: string, init: RequestInit) => {
    const custom = extra?.(url, init);
    if (custom) return custom;
    if (url.endsWith(`/users/${USER_UUID}`)) return json(userDetail());
    return json({ items: [], nextCursor: null });
  };

const renderDetail = () =>
  render(
    <MemoryRouter initialEntries={[`/usuarios/${USER_UUID}`]}>
      <Routes>
        <Route path="usuarios/:id" element={<UserDetailPage />} />
      </Routes>
    </MemoryRouter>,
  );

describe('ações destrutivas', () => {
  it('viewer vê a ficha mas as ações ficam desabilitadas e não abrem o modal', async () => {
    await readySession(detailHandler(), 'viewer');
    renderDetail();
    const btn = await screen.findByRole('button', { name: ta('admin.actions.disable') });
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    await userEvent.setup().click(btn);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(ta('admin.actions.viewerNote'))).toBeInTheDocument();
  });

  it('step-up, motivo e confirmação: manda CSRF, Idempotency-Key e reason', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    await readySession(
      detailHandler((url, init) => {
        if (init.method === 'POST') {
          calls.push({ url, init });
          if (url.endsWith('/auth/stepup'))
            return json({ stepUpUntil: new Date(Date.now() + 300_000).toISOString() });
          return json({ ok: true, revoked: 2 });
        }
        return undefined;
      }),
    );
    renderDetail();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: ta('admin.actions.disable') }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleName(
      ta('admin.dialog.confirmTitle', { action: ta('admin.actions.disable') }),
    );
    const submit = within(dialog).getByRole('button', { name: ta('admin.dialog.submit') });

    await user.click(submit);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(ta('admin.dialog.error.reason'));
    expect(calls).toHaveLength(0);

    await user.type(
      within(dialog).getByLabelText(ta('admin.dialog.reason')),
      'abuso confirmado no suporte',
    );
    await user.type(within(dialog).getByLabelText(ta('admin.dialog.code')), '123456');
    await user.click(submit);
    expect(within(dialog).getByRole('alert')).toHaveTextContent(ta('admin.dialog.error.confirm'));
    expect(calls).toHaveLength(0);

    await user.click(within(dialog).getByRole('checkbox'));
    await user.click(submit);
    expect(await within(dialog).findByText(ta('admin.dialog.done'))).toBeInTheDocument();
    expect(calls.map((c) => c.url.replace(/.*admin-api/, ''))).toEqual([
      '/auth/stepup',
      `/users/${USER_UUID}/disable`,
    ]);
    const action = calls[1]!;
    expect(headerOf(action.init, 'x-csrf-token')).toBe('csrf-token-1');
    expect(headerOf(action.init, 'idempotency-key')).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(JSON.parse(String(action.init.body))).toEqual({ reason: 'abuso confirmado no suporte' });
    expect(action.init.credentials).toBe('include');
  });
});

describe('Idempotency-Key', () => {
  const open = async (handler: (url: string, init: RequestInit) => Response) => {
    const { session } = await readySession(handler);
    session.store.setState({ stepUpUntil: Date.now() + 200_000 });
    render(
      <ActionDialog
        action={ACTIONS.revokeSessions}
        userId={USER_UUID}
        onClose={() => undefined}
        onDone={() => undefined}
      />,
    );
    return userEvent.setup();
  };
  const keys: (string | undefined)[] = [];

  it('reusa a chave no retry com o mesmo texto e troca quando o motivo muda', async () => {
    keys.length = 0;
    let n = 0;
    const user = await open((_url, init) => {
      keys.push(headerOf(init, 'idempotency-key'));
      n += 1;
      return n <= 2 ? apiError(500, 'INTERNAL') : json({ ok: true, revoked: 1 });
    });
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText(ta('admin.dialog.reason')), 'motivo numero um');
    await user.click(within(dialog).getByRole('checkbox'));
    const submit = within(dialog).getByRole('button', { name: ta('admin.dialog.submit') });
    await user.click(submit);
    await within(dialog).findByRole('alert');
    await user.click(submit);
    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[1]).toBe(keys[0]);

    await user.type(within(dialog).getByLabelText(ta('admin.dialog.reason')), ' alterado');
    await user.click(submit);
    await within(dialog).findByText(ta('admin.dialog.done'));
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('STEP_UP_REQUIRED volta a pedir o código', async () => {
    const user = await open(() => apiError(403, 'STEP_UP_REQUIRED'));
    const dialog = screen.getByRole('dialog');
    await user.type(
      within(dialog).getByLabelText(ta('admin.dialog.reason')),
      'motivo suficiente aqui',
    );
    await user.click(within(dialog).getByRole('checkbox'));
    await user.click(within(dialog).getByRole('button', { name: ta('admin.dialog.submit') }));
    expect(await within(dialog).findByLabelText(ta('admin.dialog.code'))).toBeInTheDocument();
  });
});

describe('métricas', () => {
  it('completa com zero os dias que o servidor omite', () => {
    const points = fillDays(
      {
        from: '2026-12-01',
        to: '2026-12-04',
        days: [{ day: '2026-12-02', signups: 3, activeUsers: 1, xp: 9, lessonsCompleted: 2 }],
      },
      'signups',
    );
    expect(points.map((p) => p.value)).toEqual([0, 3, 0, 0]);
    expect(rangeOf(7, Date.parse('2026-12-13T10:00:00Z'))).toEqual({
      from: '2026-12-07',
      to: '2026-12-13',
    });
  });

  it('gráfico tem resumo acessível e alternativa em tabela', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await readySession(() =>
      json({
        from: day,
        to: day,
        days: [{ day, signups: 4, activeUsers: 2, xp: 10, lessonsCompleted: 1 }],
      }),
    );
    renderApp('/metricas');
    const chart = await screen.findByRole('img');
    expect(chart).toHaveAccessibleName(/Usuários ativos.*máximo 2/);
    await userEvent.setup().click(screen.getByRole('button', { name: ta('admin.metrics.table') }));
    expect(screen.getByRole('table')).toBeInTheDocument();
  });
});

describe('auditoria', () => {
  it('filtra por resultado e mostra ícone + texto', async () => {
    const urls: string[] = [];
    await readySession((url) => {
      urls.push(url);
      return json({
        items: [
          {
            chainSeq: 7,
            occurredAt: '2026-12-12T12:00:00.000Z',
            adminId: null,
            adminEmail: 'op@example.invalid',
            action: 'admin.user.disable',
            targetUserId: null,
            result: 'denied',
            reason: null,
            requestId: null,
            code: 'STEP_UP_REQUIRED',
            scope: null,
          },
        ],
        nextCursor: null,
      });
    });
    renderApp('/auditoria');
    expect(await screen.findByText('admin.user.disable')).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: ta('admin.audit.list') })).getByText(
        ta('admin.result.denied'),
      ),
    ).toBeInTheDocument();
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText(ta('admin.audit.result')), 'denied');
    await user.click(screen.getByRole('button', { name: ta('admin.audit.apply') }));
    await waitFor(() => expect(urls.some((u) => u.includes('result=denied'))).toBe(true));
  });
});
