import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { VitePWA } from 'vite-plugin-pwa';

// /health do dev server, espelhando o Caddyfile.web usado em prod (healthcheck do compose).
const health = (): Plugin => ({
  name: 'cifrai-health',
  configureServer(server) {
    server.middlewares.use('/health', (_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });
  },
});

// O admin (ADR-0007) nao e instalavel: o vite-plugin-pwa injeta <link rel="manifest"> em todas as entradas HTML.
const stripAdminManifest = (): Plugin => ({
  name: 'cifrai-admin-no-manifest',
  enforce: 'post',
  transformIndexHtml: {
    order: 'post',
    handler(html, ctx) {
      if (!/(^|\/)admin\/index\.html$/.test(ctx.path)) return html;
      return html
        .replace(/<link[^>]*rel="manifest"[^>]*>\s*/g, '')
        .replace(/<link[^>]*rel="apple-touch-icon"[^>]*>\s*/g, '')
        .replace(/<meta[^>]*name="theme-color"[^>]*>\s*/g, '');
    },
  },
});

export default defineConfig({
  cacheDir: process.env['VITE_CACHE_DIR'] ?? 'node_modules/.vite',
  plugins: [
    react(),
    tailwindcss(),
    health(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: false,
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'CifrAI',
        short_name: 'CifrAI',
        description: 'Aprenda violão do zero, em lições curtas.',
        lang: 'pt-BR',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        theme_color: '#a8330f',
        background_color: '#fbf5ea',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          {
            src: 'icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,webmanifest}'],
        navigateFallback: '/index.html',
        // Admin (ADR-0007): fora do precache e do fallback offline. A 2a entrada do Vite fica em /admin/ (dist/admin/**);
        // chunks/assets proprios do admin devem ter nome com prefixo "admin" (assets/admin*) para casar aqui.
        globIgnores: ['admin/**', '**/admin/**', '**/assets/admin*'],
        navigateFallbackDenylist: [/^\/api\//, /^\/admin(\/|$)/, /^\/admin-api(\/|$)/],
        cleanupOutdatedCaches: true,
        skipWaiting: true,
        clientsClaim: true,
      },
    }),
    stripAdminManifest(),
  ],
  build: {
    rollupOptions: {
      // 2a entrada: painel admin em /admin/ (ADR-0007), fora do bundle do app e do precache do SW.
      input: {
        index: fileURLToPath(new URL('./index.html', import.meta.url)),
        admin: fileURLToPath(new URL('./admin/index.html', import.meta.url)),
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 8080,
    strictPort: true,
    // Atras do Caddy o Host e "localhost"/dominio do proxy; HMR usa a origem da pagina (wss).
    allowedHosts: true,
    proxy: {
      '/api': {
        target: process.env['API_PROXY_TARGET'] ?? 'http://localhost:3000',
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
  test: {
    environment: 'happy-dom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
