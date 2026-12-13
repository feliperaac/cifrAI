import { defineConfig } from '@playwright/test';

// Servidor de dev próprio e efêmero (porta 5199): o catálogo/lição de fixture só existe em DEV com VITE_DEV_FIXTURES=1 (ligado abaixo), e
// o conteúdo real fica de fora. A API é redirecionada para uma porta sem serviço e, além disso, bloqueada
// em e2e/fixtures.ts: o teste nunca toca o stack dev nem o banco.
const PORT = 5199;
// Segundo servidor efêmero SEM fixtures: serve o conteúdo real (U0) e o painel /admin/ (2ª entrada do Vite).
const REAL_PORT = 5198;

export default defineConfig({
  testDir: './e2e',
  outputDir: './test-results',
  fullyParallel: true,
  forbidOnly: process.env['CI'] !== undefined,
  retries: process.env['CI'] !== undefined ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: 'pt-BR',
    timezoneId: 'America/Rio_Branco',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'mobile-360x640', use: { viewport: { width: 360, height: 640 }, hasTouch: true } },
    { name: 'desktop-1280x800', use: { viewport: { width: 1280, height: 800 } } },
  ],
  webServer: [
    {
      command: `pnpm exec vite --port ${PORT} --strictPort --host 127.0.0.1`,
      url: `http://localhost:${PORT}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        VITE_DEV_FIXTURES: '1',
        API_PROXY_TARGET: 'http://127.0.0.1:9',
        VITE_CACHE_DIR: 'node_modules/.vite-e2e',
      },
    },
    {
      command: `pnpm exec vite --port ${REAL_PORT} --strictPort --host 127.0.0.1`,
      url: `http://localhost:${REAL_PORT}/health`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        VITE_DEV_FIXTURES: '',
        API_PROXY_TARGET: 'http://127.0.0.1:9',
        VITE_CACHE_DIR: 'node_modules/.vite-e2e-real',
      },
    },
  ],
});
