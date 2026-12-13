import { expect, test } from './fixtures';
import { scanA11y } from './a11y';

// Conteúdo real (U0), não o fixture: servidor da porta 5198.
test.use({ baseURL: 'http://localhost:5198' });

test('trilha com a U0 real: sem overflow horizontal e alvos >= 48 px', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sua trilha' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Conhecendo o violão' })).toBeVisible();
  const lessons = page.locator('.path-node');
  expect(await lessons.count()).toBeGreaterThan(3);

  const overflow = await page.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
  expect(overflow.sw).toBeLessThanOrEqual(overflow.cw);

  const issues = await scanA11y(page);
  expect(issues).toEqual([]);

  // um nó atual e os demais bloqueados em conta nova
  await expect(page.locator('.path-node[data-state="current"]')).toHaveCount(1);
  for (const box of await lessons.evaluateAll((els) =>
    els.map((e) => {
      const r = e.getBoundingClientRect();
      return { w: r.width, h: r.height, right: r.right };
    }),
  )) {
    expect(box.h).toBeGreaterThanOrEqual(48);
    expect(box.right).toBeLessThanOrEqual(page.viewportSize()?.width ?? 360);
  }
});
