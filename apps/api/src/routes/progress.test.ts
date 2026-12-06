import { describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { createArgon2Hasher } from '../auth/password.js';
import { AuthService } from '../auth/service.js';
import type { Database } from '../db/postgres.js';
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

describe('falhas do banco no sync viram erro de dominio (F1-22)', () => {
  const pgErr = (code: string, message: string, constraint?: string) =>
    Object.assign(new Error(message), { code, ...(constraint ? { constraint } : {}) });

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
      payload: {
        email: 'f1-22@example.invalid',
        password: PASSWORD,
        birthDate: '1990-01-15',
        delivery: 'token',
      },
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

  it.each([
    ['40P01', 'deadlock detected: Process 1 waits for ShareLock on transaction'],
    ['40001', 'could not serialize access due to concurrent update'],
    ['55P03', 'canceling statement due to lock timeout'],
    ['57014', 'canceling statement due to statement timeout'],
  ])(
    '%s: 503 DB_BUSY com Retry-After e corpo padrao, sem vazar SQL nem recurso',
    async (code, msg) => {
      const { app, sync, logs } = await appFailingWith(pgErr(code, msg));
      const res = await sync();
      expect(res.statusCode).toBe(503);
      expect(res.headers['retry-after']).toBe('1');
      expect(res.json()).toEqual({
        error: { code: 'DB_BUSY', message: 'Servico ocupado. Tente novamente em instantes.' },
      });
      expect(res.body).not.toMatch(/deadlock|ShareLock|serialize|timeout|transaction/i);
      expect(logs()).toMatch(/database unavailable/);
      await app.close();
    },
  );

  it('banco fora (ECONNREFUSED / pool esgotado): 503 DB_UNAVAILABLE sem Retry-After', async () => {
    for (const err of [
      pgErr('ECONNREFUSED', 'connect ECONNREFUSED 172.31.0.5:5432'),
      new Error('timeout exceeded when trying to connect'),
    ]) {
      const { app, sync } = await appFailingWith(err);
      const res = await sync();
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('DB_UNAVAILABLE');
      expect(res.body).not.toMatch(/172\.31|ECONNREFUSED|timeout/i);
      await app.close();
    }
  });

  it('23505 de outra constraint no meio do sync: 500 generico, sem Retry-After e sem vazar a constraint', async () => {
    const { app, sync } = await appFailingWith(
      pgErr(
        '23505',
        'duplicate key value violates unique constraint',
        'uq_progress_events_server_seq',
      ),
    );
    const res = await sync();
    expect(res.statusCode).toBe(500);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Erro interno do servidor.' },
    });
    expect(res.body).not.toMatch(/uq_|constraint|duplicate/i);
    await app.close();
  });
});
