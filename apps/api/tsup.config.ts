import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    server: 'src/server.ts',
    'cli/admin-bootstrap': 'src/cli/admin-bootstrap.ts',
    'cli/admin-ops': 'src/cli/admin-ops.ts',
  },
  format: ['esm'],
  target: 'node24',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  // Os pacotes shared e content sao TypeScript puro (main: src/index.ts): precisa entrar no bundle.
  noExternal: ['@cifrai/shared', '@cifrai/content'],
  sourcemap: true,
});
