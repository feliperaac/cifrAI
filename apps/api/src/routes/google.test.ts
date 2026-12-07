import { describe } from 'vitest';
import { buildApp } from '../app.js';
import { createArgon2Hasher } from '../auth/password.js';
import { AuthService } from '../auth/service.js';
import type { Database } from '../db/postgres.js';
import { collectingStream } from '../test-support/auth-http-suite.js';
import { defineGoogleHttpSuite } from '../test-support/google-http-suite.js';
import { createMemoryProgressStore } from '../test-support/memory-progress-store.js';
import { createMemoryAuthStore } from '../test-support/memory-auth-store.js';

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

describe('rotas /v1/auth Google e idade (store em memoria, verificador jose real com chave local)', () => {
  defineGoogleHttpSuite('contrato HTTP', async ({ limits, fixture, googleConfigured }) => {
    const log = collectingStream();
    const { store, users } = createMemoryAuthStore();
    const googleVerifier = googleConfigured ? fixture.verifier : undefined;
    const app = await buildApp({
      config: {
        logLevel: 'info',
        readyTimeoutMs: 200,
        sessionSecret: SECRET,
        trustProxy: false,
        allowedOrigins: [],
        googleClientId: googleConfigured ? fixture.clientId : undefined,
      },
      db,
      progressStore: createMemoryProgressStore().store,
      authService: new AuthService({
        store,
        hasher: createArgon2Hasher(),
        sessionSecret: SECRET,
        ...(googleVerifier ? { googleVerifier } : {}),
      }),
      ...(googleVerifier ? { googleVerifier } : {}),
      authLimits: limits,
      logStream: log.stream,
    });
    return {
      app,
      logs: log.text,
      secret: SECRET,
      findUsers: async ({ email, sub }) =>
        [...users.values()]
          .filter(
            (u) =>
              (email === undefined || u.email === email) &&
              (sub === undefined || u.googleSub === sub),
          )
          .map((u) => ({
            email: u.email,
            googleSub: u.googleSub,
            passwordHash: u.passwordHash,
            birthDate: u.birthDate,
            guardianConsentAt: u.guardianConsentAt,
          })),
    };
  });
});
