import { describe } from 'vitest';
import { buildApp } from '../app.js';
import { createArgon2Hasher } from '../auth/password.js';
import { AuthService } from '../auth/service.js';
import type { Database } from '../db/oracle.js';
import { collectingStream } from '../test-support/auth-http-suite.js';
import { createMemoryAuthStore } from '../test-support/memory-auth-store.js';
import { createMemoryProgressStore } from '../test-support/memory-progress-store.js';
import { defineProgressHttpSuite } from '../test-support/progress-http-suite.js';
import { testCatalog } from '../test-support/test-catalog.js';

const SECRET = 'segredo-de-teste-com-mais-de-32-caracteres';
const unused = async (): Promise<never> => {
  throw new Error('sem banco');
};
const db: Database = {
  ping: async () => {},
  withConnection: unused,
  withTransaction: unused,
  close: async () => {},
};

describe('rotas /v1/sync, /v1/progress e /v1/curriculum (store em memoria)', () => {
  defineProgressHttpSuite('contrato HTTP', async ({ progress }) => {
    const log = collectingStream();
    const { store } = createMemoryAuthStore();
    const memory = createMemoryProgressStore();
    const clock = { offsetMs: 0 };
    const app = await buildApp({
      config: {
        logLevel: 'info',
        readyTimeoutMs: 200,
        sessionSecret: SECRET,
        trustProxy: false,
        allowedOrigins: [],
        progress,
      },
      db,
      authService: new AuthService({ store, hasher: createArgon2Hasher(), sessionSecret: SECRET }),
      progressStore: memory.store,
      catalog: testCatalog(),
      now: () => new Date(Date.now() + clock.offsetMs),
      logStream: log.stream,
    });
    return {
      app,
      logs: log.text,
      clock,
      eventCount: async (userId) => memory.eventsOf(userId).length,
    };
  });
});
