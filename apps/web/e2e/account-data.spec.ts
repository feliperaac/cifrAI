import { readFile } from 'node:fs/promises';
import { expect, test } from './fixtures';
import { scanA11y } from './a11y';
import { apiError, json, mockStudentSession, STUDENT } from './mocks';

const EXPORT = {
  format: 'cifrai.export.v1',
  exportedAt: '2026-12-13T10:00:00.000Z',
  profile: {
    id: STUDENT.id,
    email: STUDENT.email,
    displayName: 'Ana',
    birthDate: null,
    guardianConsentAt: null,
    timezone: STUDENT.timezone,
    locale: STUDENT.locale,
  },
};

test.describe('meus dados e perfil (app do aluno)', () => {
  test('baixa os dados como arquivo e trata 429', async ({ page }) => {
    await mockStudentSession(page);
    let calls = 0;
    await page.route('**/api/v1/account/export', (route) => {
      calls += 1;
      return calls === 1
        ? json(route, EXPORT, 200, {
            'content-disposition': 'attachment; filename="cifrai-export.json"',
          })
        : apiError(route, 429, 'RATE_LIMITED');
    });
    await page.goto('/perfil');
    await expect(page.getByRole('heading', { name: 'Meus dados' })).toBeVisible();
    expect(await scanA11y(page)).toEqual([]);

    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Baixar meus dados' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toMatch(/^cifrai-meus-dados-\d{4}-\d{2}-\d{2}\.json$/);
    const body = JSON.parse(await readFile((await file.path()) ?? '', 'utf8')) as {
      format: string;
    };
    expect(body.format).toBe('cifrai.export.v1');
    await expect(page.getByRole('status').filter({ hasText: 'Pronto!' })).toBeVisible();

    await page.getByRole('button', { name: 'Baixar meus dados' }).click();
    await expect(page.getByRole('alert')).toContainText('muitos pedidos');
  });

  test('salva nome, canhoto e fuso', async ({ page }) => {
    await mockStudentSession(page);
    let body: Record<string, unknown> | null = null;
    await page.route('**/api/v1/account/profile', (route) => {
      body = route.request().postDataJSON() as Record<string, unknown>;
      return json(route, { user: { ...STUDENT, displayName: 'Ana Maria', leftHanded: true } });
    });
    await page.goto('/perfil');
    await page.getByLabel('Nome de exibição').fill('Ana Maria');
    await page.getByRole('switch', { name: /Sou canhoto/ }).check();
    await page.getByLabel('Fuso horário').selectOption('America/Sao_Paulo');
    await page.getByRole('button', { name: 'Salvar alterações' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Alterações salvas' })).toBeVisible();
    expect(body).toEqual({
      displayName: 'Ana Maria',
      leftHanded: true,
      timezone: 'America/Sao_Paulo',
    });
    await expect(page.getByText(/Conectado como Ana Maria|Ana Maria/).first()).toBeVisible();
  });
});
