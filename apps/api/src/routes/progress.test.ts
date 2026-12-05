import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createArgon2Hasher } from '../auth/password.js';
import { AuthService } from '../auth/service.js';
import type { Database } from '../db/oracle.js';
import { collectingStream, PASSWORD } from '../test-support/auth-http-suite.js';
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

describe('falhas do Oracle no sync viram erro de dominio (F1-22)', () => {
  const ora = (errorNum: number, message: string) =>
    Object.assign(new Error(message), { errorNum });

  async function appFailingWith(error: Error) {
    const log = collectingStream();
    const { store } = createMemoryAuthStore();
    const memory = createMemoryProgressStore();
    const app = await buildApp({
      config: {
        logLevel: 'info',
        readyTimeoutMs: 200,
        sessionSecret: SECRET,
        trustProxy: false,
        allowedOrigins: [],
      },
      db,
      authService: new AuthService({ store, hasher: createArgon2Hasher(), sessionSecret: SECRET }),
      progressStore: {
        ...memory.store,
        transaction: async () => {
          throw error;
        },
      },
      catalog: testCatalog(),
      logStream: log.stream,
    });
    const reg = await app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      headers: { host: 'app.test', origin: 'https://app.test' },
      payload: { email: 'f1-22@example.invalid', password: PASSWORD, delivery: 'token' },
    });
    const bearer = { authorization: `Bearer ${reg.json().sessionToken as string}` };
    const sync = () =>
      app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: bearer,
        payload: {
          deviceId: '3f2b8f4e-6a1c-4d7e-9b52-1c0e5a7d9f10',
          sentAt: new Date().toISOString(),
          events: [{ eventId: '3f2b8f4e-6a1c-4d7e-9b52-1c0e5a7d9f11' }],
        },
      });
    return { app, sync, logs: log.text };
  }

  it('ORA-00060 (deadlock): 503 com Retry-After e corpo padrao, sem vazar SQL nem recurso', async () => {
    const { app, sync, logs } = await appFailingWith(
      ora(60, 'ORA-00060: deadlock detected while waiting for resource'),
    );
    const res = await sync();
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.json()).toEqual({
      error: { code: 'DB_BUSY', message: 'Servico ocupado. Tente novamente em instantes.' },
    });
    expect(res.body).not.toMatch(/ORA|deadlock|resource/i);
    expect(logs()).toMatch(/database unavailable/);
    await app.close();
  });

  it('ORA-00001 de outra constraint no meio do sync: 500 generico, sem Retry-After e sem vazar a constraint', async () => {
    const { app, sync } = await appFailingWith(
      ora(1, 'ORA-00001: unique constraint (CIFRAI_MIG.UQ_PROGRESS_EVENTS_SERVER_SEQ) violated'),
    );
    const res = await sync();
    expect(res.statusCode).toBe(500);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Erro interno do servidor.' },
    });
    expect(res.body).not.toMatch(/ORA|UQ_|constraint/i);
    await app.close();
  });
});
