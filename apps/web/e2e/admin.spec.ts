import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures';
import { scanA11y } from './a11y';
import { apiError, json } from './mocks';

const ADMIN_ID = '11111111-2222-4333-8444-555555555555';
const USER_ID = '0b1c2d3e-4f50-4162-8374-95a6b7c8d9e0';
const future = (ms: number) => new Date(Date.now() + ms).toISOString();

const me = (role: 'owner' | 'viewer') => ({
  admin: { id: ADMIN_ID, email: 'op@example.invalid', role },
  csrfToken: 'csrf-token-1',
  session: { idleExpiresAt: future(15 * 60_000), absoluteExpiresAt: future(8 * 3600_000) },
  stepUp: { active: false, until: null },
});

const detail = {
  id: USER_ID,
  email: 'ana@example.invalid',
  displayName: 'Ana',
  status: 'active',
  hasPassword: true,
  hasGoogle: false,
  ageBand: '18+',
  guardianConsentAt: null,
  timezone: 'America/Rio_Branco',
  createdAt: '2026-11-15T15:00:00.000Z',
  disabledAt: null,
  deletionScheduledFor: null,
  xpTotal: 120,
  streakCurrent: 3,
  streakBest: 5,
  progressEpoch: 0,
  lastActivityDate: '2026-12-10',
};

interface Calls {
  login: unknown[];
  stepUp: unknown[];
  actions: { path: string; body: unknown; key: string | undefined; csrf: string | undefined }[];
}

/** API do admin simulada. `signedIn` começa falso: `/me` responde 401 até o login. */
async function mockAdmin(
  page: Page,
  role: 'owner' | 'viewer',
  startSigned = false,
): Promise<Calls> {
  const calls: Calls = { login: [], stepUp: [], actions: [] };
  let signedIn = startSigned;
  await page.route('**/admin-api/**', async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/^\/admin-api/, '');
    if (path === '/me')
      return signedIn ? json(route, me(role)) : apiError(route, 401, 'UNAUTHORIZED');
    if (path === '/auth/login') {
      calls.login.push(request.postDataJSON());
      signedIn = true;
      return json(route, {
        csrfToken: 'csrf-token-1',
        idleExpiresAt: future(15 * 60_000),
        absoluteExpiresAt: future(8 * 3600_000),
      });
    }
    if (path === '/auth/stepup') {
      calls.stepUp.push(request.postDataJSON());
      return json(route, { stepUpUntil: future(5 * 60_000) });
    }
    if (path === '/users') {
      return json(route, {
        items: [
          {
            id: USER_ID,
            emailMasked: 'a***@example.invalid',
            status: 'active',
            hasPassword: true,
            hasGoogle: false,
            createdAt: '2026-11-15T15:00:00.000Z',
            xpTotal: 120,
            streakCurrent: 3,
          },
        ],
        nextCursor: null,
      });
    }
    if (path === `/users/${USER_ID}`) return json(route, detail);
    if (path.startsWith(`/users/${USER_ID}/`) && request.method() === 'GET') {
      return json(route, { items: [], nextCursor: null });
    }
    if (request.method() === 'POST') {
      calls.actions.push({
        path,
        body: request.postDataJSON(),
        key: request.headers()['idempotency-key'],
        csrf: request.headers()['x-csrf-token'],
      });
      return json(route, { ok: true, revoked: 2 });
    }
    return apiError(route, 404, 'NOT_FOUND');
  });
  return calls;
}

/** Dev server do Vite não reescreve /admin/<rota> para admin/index.html (o Caddy faz em prod): entra por /admin/ e navega. */
async function openDetail(page: Page): Promise<void> {
  await page.goto('/admin/');
  await page.getByRole('link', { name: /a\*\*\*@example\.invalid/ }).click();
  await expect(page.getByText('ana@example.invalid')).toBeVisible();
}

test.describe('painel admin (/admin/)', () => {
  test('login mockado, lista de contas e detalhe', async ({ page }) => {
    const calls = await mockAdmin(page, 'owner');
    await page.goto('/admin/');
    await expect(page.getByRole('heading', { name: /entrar|painel/i })).toBeVisible();
    await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
    expect(await scanA11y(page)).toEqual([]);

    await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    await expect(page.getByRole('alert')).toBeVisible(); // campos vazios
    await page.getByLabel('E-mail').fill('op@example.invalid');
    await page.getByLabel('Senha', { exact: true }).fill('senha-do-operador-1');
    await page.getByLabel(/Código do autenticador/).fill('123456');
    await page.getByRole('button', { name: 'Entrar', exact: true }).click();

    await expect(page.getByRole('heading', { name: 'Usuários', level: 1 })).toBeVisible();
    expect(calls.login).toHaveLength(1);
    await expect(page).toHaveURL(/\/admin\/usuarios$/);
    await expect(
      page.getByRole('list', { name: /usuários|contas/i }).getByRole('link'),
    ).toHaveCount(1);
    await expect(page.getByText('a***@example.invalid')).toBeVisible();
    expect(await scanA11y(page)).toEqual([]);

    await page.getByRole('link', { name: /a\*\*\*@example\.invalid/ }).click();
    await expect(page.getByText('ana@example.invalid')).toBeVisible();
    expect(await scanA11y(page)).toEqual([]);
  });

  test('ação com step-up: modal em tela cheia, foco preso, Esc fecha, envia com Idempotency-Key e CSRF', async ({
    page,
  }) => {
    const calls = await mockAdmin(page, 'owner', true);
    await openDetail(page);
    const trigger = page.getByRole('button', { name: 'Revogar sessões' });
    await trigger.focus();
    await trigger.click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(page.getByLabel(/Motivo/)).toBeFocused();

    // em 360x640 o diálogo cabe na tela (rolagem interna), sem estourar a largura
    const vp = page.viewportSize();
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    if (vp !== null && vp.width <= 400 && box !== null) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(vp.width + 0.5);
      expect(box.width).toBeGreaterThanOrEqual(vp.width * 0.9);
    }
    expect(await scanA11y(page)).toEqual([]);

    // Tab nunca escapa do modal; Shift+Tab do primeiro vai ao último
    const insideDialog = () =>
      page.evaluate(() => document.activeElement?.closest('[role=dialog]') !== null);
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      expect(await insideDialog()).toBe(true);
    }
    await page.getByLabel(/Motivo/).focus();
    await page.keyboard.press('Shift+Tab');
    expect(await insideDialog()).toBe(true);

    // Esc fecha e devolve o foco ao botão de origem
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();

    // validações antes de enviar
    await trigger.click();
    await page.getByRole('button', { name: 'Executar', exact: true }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    expect(calls.actions).toHaveLength(0);

    await page.getByLabel(/Motivo/).fill('Pedido do titular por e-mail');
    await page.getByLabel(/Código do autenticador \(6 dígitos\)/).fill('654321');
    await page.getByRole('checkbox').first().check();
    await page.getByRole('button', { name: 'Executar', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: /Ação concluída/ })).toBeVisible();

    expect(calls.stepUp).toEqual([{ code: '654321' }]);
    expect(calls.actions).toHaveLength(1);
    expect(calls.actions[0]).toMatchObject({
      path: `/users/${USER_ID}/revoke-sessions`,
      body: { reason: 'Pedido do titular por e-mail' },
      csrf: 'csrf-token-1',
    });
    expect(calls.actions[0]?.key).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('viewer: ações desabilitadas e nenhum diálogo abre', async ({ page }) => {
    const calls = await mockAdmin(page, 'viewer', true);
    await openDetail(page);
    await expect(
      page.getByText(/Perfil viewer: as ações ficam desabilitadas/).first(),
    ).toBeVisible();
    const buttons = page.locator('.adm-actions button');
    expect(await buttons.count()).toBeGreaterThan(0);
    for (const b of await buttons.all()) {
      await expect(b).toHaveAttribute('aria-disabled', 'true');
      await b.click({ force: true });
    }
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(calls.actions).toHaveLength(0);
  });
});

test('foco visível (outline ou sombra) em controles do login do admin e do app', async ({
  page,
}) => {
  await mockAdmin(page, 'owner');
  for (const url of ['/admin/', '/entrar']) {
    await page.goto(url);
    // a página precisa estar montada (sem isso o Tab cai no body) antes de navegar por teclado
    await page.locator('input').first().waitFor({ state: 'visible' });
    // 1º Tab = skip-link; 3 Tabs cobrem campos e botões
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Tab');
      // o outline pode estar em transição logo após o foco: reavalia até estabilizar
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const el = document.activeElement;
              if (el === null || el === document.body) return 'none';
              const s = getComputedStyle(el);
              const outline = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0;
              return outline || s.boxShadow !== 'none' ? 'ok' : 'none';
            }),
          { message: `${url} Tab ${i + 1}`, timeout: 3000 },
        )
        .toBe('ok');
    }
  }
});
