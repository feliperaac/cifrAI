import { test as base, expect } from '@playwright/test';

/** Toda chamada à API é recusada: convidado funciona 100% local e nada chega ao stack dev. */
export const test = base.extend({
  page: async ({ page }, provide) => {
    await page.route('**/api/**', (route) => route.abort('connectionrefused'));
    await provide(page);
  },
});

export { expect };
