import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/** Responde o exercício atual de qualquer tipo (acertar não é o ponto: não há castigo por errar). */
async function answerCurrentExercise(page: Page): Promise<void> {
  const check = page.getByRole('button', { name: 'Verificar' });
  const radios = page.getByRole('radio');
  if ((await radios.count()) > 0) {
    await radios.first().check({ force: true });
  } else if ((await page.getByTestId('pair-left-0').count()) > 0) {
    const n = await page.locator('[data-testid^="pair-left-"]').count();
    for (let i = 0; i < n; i++) {
      await page.getByTestId(`pair-left-${i}`).click();
      await page.getByTestId(`pair-right-${i}`).click();
    }
  } else if ((await page.getByRole('button', { name: /^Mover .* para baixo$/ }).count()) > 0) {
    // ordem: Verificar só habilita depois de mover um item
    await page
      .getByRole('button', { name: /^Mover .* para baixo$/ })
      .first()
      .click();
  } else if ((await page.getByRole('button', { name: /^Corda \d, casa \d$/ }).count()) > 0) {
    await page
      .getByRole('button', { name: /^Corda \d, casa \d$/ })
      .first()
      .click();
  } else {
    await page.getByRole('button', { name: 'Já pratiquei' }).click();
    await page.getByRole('radio', { name: 'Consegui' }).check({ force: true });
  }
  await check.click();
}

async function readXp(page: Page): Promise<{ total: number; today: number }> {
  const text = (await page.getByTestId('progress-compact').innerText()).replace(/\s+/g, ' ');
  return {
    total: Number(/^\D*(\d+)\s*XP/.exec(text)?.[1]),
    today: Number(/XP de hoje:\s*(\d+)/.exec(text)?.[1]),
  };
}

test('abrir app, concluir lição, XP sobe e meta/sequência atualizam', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sua trilha' })).toBeVisible();

  const before = await readXp(page);
  expect(before).toEqual({ total: 0, today: 0 });
  await expect(page.getByTestId('goal-card')).toContainText('0 de 20 XP hoje');
  await expect(page.getByTestId('streak-card')).toContainText('Faça uma lição hoje');

  await page.getByRole('link', { name: /Lição 1: Conhecendo o violão/ }).click();
  await expect(page).toHaveURL(/\/licao\/u99\.l01$/);
  await expect(page.getByText('Vale 20 XP')).toBeVisible();
  await page.getByRole('button', { name: 'Começar' }).click();

  for (let n = 1; n <= 11; n++) {
    await expect(page.getByText(`Exercício ${n} de 11`)).toBeVisible();
    await answerCurrentExercise(page);
    const last = n === 11;
    const next = page.getByRole('button', { name: last ? 'Ver resultado' : 'Continuar' });
    await expect(next).toBeEnabled();
    await next.click();
  }

  await expect(page.getByRole('heading', { name: 'Lição concluída!' })).toBeVisible();
  await expect(page.getByText(/Você ganhou \d+ XP/)).toBeVisible();
  await page
    .getByRole('link', { name: 'Voltar para a trilha' })
    .or(page.getByRole('button', { name: 'Voltar para a trilha' }))
    .click();

  await expect(page.getByRole('heading', { name: 'Sua trilha' })).toBeVisible();
  await expect.poll(async () => (await readXp(page)).total).toBeGreaterThan(0);
  const after = await readXp(page);
  expect(after.today).toBe(after.total);
  await expect(page.getByTestId('goal-card')).toContainText(`${after.today} de 20 XP hoje`);
  await expect(page.getByTestId('streak-card')).toContainText('Hoje já conta');
});
