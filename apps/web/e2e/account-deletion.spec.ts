import { expect, test } from './fixtures';
import { scanA11y } from './a11y';
import { apiError, json, mockStudentSession } from './mocks';

test.describe('exclusão de conta (app do aluno)', () => {
  test('reauth + EXCLUIR, agenda, mostra a data e cancela', async ({ page }) => {
    await mockStudentSession(page);
    let deletionBody: Record<string, unknown> | null = null;
    let cancelAttempts = 0;
    await page.route('**/api/v1/account/deletion', async (route) => {
      const request = route.request();
      if (request.method() === 'POST') {
        deletionBody = request.postDataJSON() as Record<string, unknown>;
        return json(route, {
          status: 'scheduled',
          // 2026-12-20T03:00Z = 19/12 22:00 em Rio Branco (UTC-5): prova o fuso
          scheduledFor: '2026-12-20T03:00:00.000Z',
          immediate: false,
        });
      }
      cancelAttempts += 1;
      if (cancelAttempts === 1) return apiError(route, 401, 'INVALID_CREDENTIALS');
      return json(route, { status: 'cancelled' });
    });

    await page.goto('/perfil');
    const open = page.getByRole('button', { name: 'Excluir minha conta' });
    await open.click();
    await expect(page.getByRole('heading', { name: 'Excluir minha conta' })).toBeFocused();

    const submit = page.getByRole('button', { name: 'Excluir minha conta' });
    await expect(submit).toBeDisabled();
    await page.getByLabel('Sua senha').fill('senha-correta-123');
    await page.getByLabel(/Digite EXCLUIR para confirmar/).fill('excluir');
    await expect(submit).toBeDisabled();
    expect(await scanA11y(page)).toEqual([]);

    await page.getByLabel(/Digite EXCLUIR para confirmar/).fill('EXCLUIR');
    await expect(submit).toBeEnabled();
    await submit.click();

    await expect(page).toHaveURL(/\/conta\/exclusao-agendada$/);
    expect(deletionBody).toMatchObject({
      confirmation: 'EXCLUIR',
      immediate: false,
      password: 'senha-correta-123',
    });
    await expect(page.getByRole('heading', { name: 'Exclusão agendada' })).toBeVisible();
    await expect(page.getByText(/será apagada em 19 de dezembro de 2026.*22:00/)).toBeVisible();

    // cancelar: 1ª tentativa com credencial errada, 2ª ok
    await page.getByLabel('Sua senha').fill('errada');
    await page.getByRole('button', { name: 'Cancelar a exclusão' }).click();
    await expect(page.getByRole('alert')).toContainText(/não confere|incorreta/i);
    await expect(page).toHaveURL(/\/conta\/exclusao-agendada$/);
  });

  test('cancelar com sucesso mostra "Exclusão cancelada" e o link Entrar', async ({ page }) => {
    await mockStudentSession(page);
    await page.route('**/api/v1/account/deletion', (route) =>
      route.request().method() === 'POST'
        ? json(route, {
            status: 'scheduled',
            scheduledFor: '2026-12-20T03:00:00.000Z',
            immediate: false,
          })
        : json(route, { status: 'cancelled' }),
    );
    await page.goto('/perfil');
    await page.getByRole('button', { name: 'Excluir minha conta' }).click();
    await page.getByLabel('Sua senha').fill('senha-correta-123');
    await page.getByLabel(/Digite EXCLUIR/).fill('EXCLUIR');
    await page.getByRole('button', { name: 'Excluir minha conta' }).click();
    await page.getByLabel('Sua senha').fill('senha-correta-123');
    await page.getByRole('button', { name: 'Cancelar a exclusão' }).click();
    await expect(page.getByText(/Exclusão cancelada/)).toBeVisible({ timeout: 2000 });
    await expect(page.getByRole('link', { name: 'Entrar' })).toBeVisible();
  });

  test('erro de senha ao excluir mantém o formulário e não navega', async ({ page }) => {
    await mockStudentSession(page);
    await page.route('**/api/v1/account/deletion', (r) => apiError(r, 401, 'INVALID_CREDENTIALS'));
    await page.goto('/perfil');
    await page.getByRole('button', { name: 'Excluir minha conta' }).click();
    await page.getByLabel('Sua senha').fill('errada');
    await page.getByLabel(/Digite EXCLUIR/).fill('EXCLUIR');
    await page.getByRole('button', { name: 'Excluir minha conta' }).click();
    await expect(page.getByRole('alert')).toContainText('Senha incorreta');
    await expect(page).toHaveURL(/\/perfil$/);
  });

  test('login de conta com exclusão agendada (403) mostra o painel com a data', async ({
    page,
  }) => {
    await page.route('**/api/v1/auth/providers', (r) => json(r, { google: null }));
    await page.route('**/api/v1/auth/login', (r) =>
      apiError(r, 403, 'ACCOUNT_PENDING_DELETION', { scheduledFor: '2026-12-20T03:00:00.000Z' }),
    );
    await page.goto('/entrar');
    await page.getByLabel('E-mail').fill('ana@example.invalid');
    await page.getByLabel('Senha', { exact: true }).fill('senha-correta-123');
    await page.getByRole('button', { name: 'Entrar', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Exclusão agendada' })).toBeVisible();
    await expect(page.getByText(/19 de dezembro de 2026.*22:00/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cancelar a exclusão' })).toBeVisible();
    expect(await scanA11y(page)).toEqual([]);
  });

  test('sem dado em memória, /conta/exclusao-agendada volta ao início', async ({ page }) => {
    await page.goto('/conta/exclusao-agendada');
    await expect(page).toHaveURL(/\/$/);
  });
});
