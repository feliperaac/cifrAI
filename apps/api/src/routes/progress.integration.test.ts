// Integracao real contra o Oracle de dev (F1-08). Roda so com RUN_DB_TESTS=1 (ver docs/validacao.md):
//   docker compose -f compose.yaml -f compose.dev.yaml run --rm --no-deps -e RUN_DB_TESTS=1 api \
//     pnpm exec vitest run src/routes/progress.integration.test.ts
// Usa apenas usuarios f1-08-*@example.invalid e os remove (ON DELETE CASCADE) antes e depois.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { hexToUuid, uuidToBuffer } from '../auth/ids.js';
import { loadConfig } from '../config.js';
import { createOracleDatabase, type Database } from '../db/oracle.js';
import { collectingStream, PASSWORD } from '../test-support/auth-http-suite.js';
import {
  defineProgressHttpSuite,
  PROGRESS_EMAIL_PATTERN,
} from '../test-support/progress-http-suite.js';
import { createOracleProgressStore } from '../repositories/progress-repository.js';
import { testCatalog } from '../test-support/test-catalog.js';

const enabled = process.env.RUN_DB_TESTS === '1';

describe.skipIf(!enabled)('rotas /v1/sync e /v1/progress (Oracle real)', () => {
  let db: Database;
  let config: ReturnType<typeof loadConfig>;

  const purge = () =>
    db.withTransaction(async (conn) => {
      await conn.execute(`DELETE FROM USERS WHERE EMAIL LIKE :p`, { p: PROGRESS_EMAIL_PATTERN });
    });
  const count = (sql: string, binds: Record<string, unknown> = {}) =>
    db.withConnection(async (conn) => {
      const r = await conn.execute<{ N: number }>(sql, binds as never);
      return r.rows![0]!.N;
    });

  beforeAll(async () => {
    config = loadConfig(process.env);
    db = await createOracleDatabase(config.oracle);
    await purge();
  });
  afterAll(async () => {
    await purge();
    expect(
      await count(`SELECT COUNT(1) AS N FROM USERS WHERE EMAIL LIKE :p`, {
        p: PROGRESS_EMAIL_PATTERN,
      }),
    ).toBe(0);
    await db.close();
  });

  const make = async (progress = config.progress) => {
    const log = collectingStream();
    const clock = { offsetMs: 0 };
    const app = await buildApp({
      config: { ...config, allowedOrigins: [], progress },
      db,
      catalog: testCatalog(),
      now: () => new Date(Date.now() + clock.offsetMs),
      authLimits: {
        registerPerIp: { max: 1000, windowMs: 60_000 },
        loginPerIp: { max: 1000, windowMs: 60_000 },
        mePerIp: { max: 1000, windowMs: 60_000 },
        logoutPerIp: { max: 1000, windowMs: 60_000 },
        loginFailuresPerEmail: { max: 1000, windowMs: 60_000 },
      },
      logStream: log.stream,
    });
    return {
      app,
      logs: log.text,
      clock,
      eventCount: (userId: string) =>
        count(`SELECT COUNT(1) AS N FROM PROGRESS_EVENTS WHERE USER_ID = :u`, {
          u: uuidToBuffer(userId),
        }),
    };
  };

  defineProgressHttpSuite('contrato HTTP', ({ progress }) => make({ ...progress }));

  describe('efeitos no banco', () => {
    const headers = { host: 'app.test', origin: 'https://app.test' };
    const registerUser = async (app: Awaited<ReturnType<typeof make>>['app']) => {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/auth/register',
        headers,
        payload: {
          email: `f1-08-${randomUUID().slice(0, 12)}@example.invalid`,
          password: PASSWORD,
          delivery: 'token',
          timezone: 'America/Rio_Branco',
        },
      });
      return {
        id: res.json().user.id as string,
        bearer: { authorization: `Bearer ${res.json().sessionToken as string}` },
      };
    };
    const lesson = (deviceId: string, over: Record<string, unknown> = {}, seq = 1) => ({
      eventId: randomUUID(),
      type: 'lesson.completed',
      schemaVersion: 1,
      payload: { lessonId: 'u01.l01', exercisesTotal: 5, exercisesCorrect: 5, durationSeconds: 90 },
      contentVersion: 'dev',
      deviceId,
      clientSeq: seq,
      clientTs: new Date().toISOString(),
      clientTz: 'America/Rio_Branco',
      ...over,
    });

    it('grava o log e as projecoes: hash de 32 bytes, LOCAL_DATE, LATE, SYNC_DEVICES e estado', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      const e = lesson(device);
      const res = await app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: u.bearer,
        payload: { deviceId: device, sentAt: new Date().toISOString(), events: [e] },
      });
      expect(res.statusCode).toBe(200);
      const row = await db.withConnection(async (conn) => {
        const r = await conn.execute<{
          LEN: number;
          D: string;
          LATE: number;
          SUBJECT: string;
          SEQ: number;
          GUEST: string | null;
        }>(
          `SELECT UTL_RAW.LENGTH(PAYLOAD_HASH) AS LEN, TO_CHAR(LOCAL_DATE, 'YYYY-MM-DD') AS D, LATE,
                  SUBJECT_KEY AS SUBJECT, SERVER_SEQ AS SEQ, RAWTOHEX(GUEST_ID) AS GUEST
             FROM PROGRESS_EVENTS WHERE ID = :id`,
          { id: uuidToBuffer(e.eventId) },
        );
        return r.rows![0]!;
      });
      expect(row).toMatchObject({ LEN: 32, LATE: 0, SUBJECT: 'u01.l01', GUEST: null });
      expect(row.SEQ).toBeGreaterThan(0);
      const dev = await count(
        `SELECT COUNT(1) AS N FROM SYNC_DEVICES WHERE USER_ID = :u AND LAST_CLIENT_SEQ = 1`,
        { u: uuidToBuffer(u.id) },
      );
      expect(dev).toBe(1);
      const st = await db.withConnection(async (conn) => {
        const r = await conn.execute<{ XP: number; V: number; BEST: number; LAST: string }>(
          `SELECT XP_TOTAL AS XP, STATE_VERSION AS V, STREAK_BEST AS BEST,
                  TO_CHAR(STREAK_LAST_DATE, 'YYYY-MM-DD') AS LAST
             FROM USER_PROGRESS_STATE WHERE USER_ID = :u`,
          { u: uuidToBuffer(u.id) },
        );
        return r.rows![0]!;
      });
      expect(st).toMatchObject({ XP: 20, V: 1, BEST: 1, LAST: row.D });
    });

    it('corrida real na PK entre usuarios: um aceita, o outro EVENT_OWNED_BY_OTHER, sem 500', async () => {
      const { app } = await make();
      const a = await registerUser(app);
      const b = await registerUser(app);
      const deviceA = randomUUID();
      const deviceB = randomUUID();
      const shared = randomUUID();
      const send = (u: typeof a, device: string) =>
        app.inject({
          method: 'POST',
          url: '/v1/sync',
          headers: u.bearer,
          payload: {
            deviceId: device,
            sentAt: new Date().toISOString(),
            events: [lesson(device, { eventId: shared })],
          },
        });
      const [ra, rb] = await Promise.all([send(a, deviceA), send(b, deviceB)]);
      expect([ra.statusCode, rb.statusCode]).toEqual([200, 200]);
      const codes = [ra, rb].map((r) => r.json().results[0].code ?? r.json().results[0].status);
      expect(codes.sort()).toEqual(['EVENT_OWNED_BY_OTHER', 'accepted']);
      expect(
        await count(`SELECT COUNT(1) AS N FROM PROGRESS_EVENTS WHERE ID = :id`, {
          id: uuidToBuffer(shared),
        }),
      ).toBe(1);
    });

    it('insertEvents com id ja existente: batchErrors vira indice duplicado (formato thin real)', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      const e = lesson(device);
      await app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: u.bearer,
        payload: { deviceId: device, sentAt: new Date().toISOString(), events: [e] },
      });
      const base = {
        userId: u.id,
        deviceId: device,
        clientSeq: 9,
        type: 'lesson.completed',
        schemaVersion: 1,
        contentVersion: 'dev',
        subjectKey: 'u01.l01',
        payloadJson: JSON.stringify(e.payload),
        payloadHash: 'ab'.repeat(32),
        clientTs: new Date(),
        effectiveTs: new Date(),
        receivedAt: new Date(),
        clientTz: 'America/Rio_Branco',
        localDate: '2026-01-01',
        late: false,
        guestId: null,
      };
      const result = await createOracleProgressStore(db).transaction((tx) =>
        tx.insertEvents([
          { ...base, id: randomUUID() },
          { ...base, id: e.eventId },
        ]),
      );
      expect(result.duplicateIndexes).toEqual([1]);
    });

    it('excluir o usuario apaga linhas nas tabelas de progresso (ON DELETE CASCADE)', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      const guestId = randomUUID();
      await app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: u.bearer,
        payload: {
          deviceId: device,
          sentAt: new Date().toISOString(),
          guestClaim: { guestId },
          events: [lesson(device)],
        },
      });
      const tables = [
        'PROGRESS_EVENTS',
        'SYNC_DEVICES',
        'USER_PROGRESS_STATE',
        'DAILY_ACTIVITY',
        'LESSON_PROGRESS',
        'GUEST_CLAIMS',
      ];
      for (const t of tables) {
        expect(
          await count(`SELECT COUNT(1) AS N FROM ${t} WHERE USER_ID = :u`, {
            u: uuidToBuffer(u.id),
          }),
          t,
        ).toBeGreaterThan(0);
      }
      await db.withTransaction(async (conn) => {
        await conn.execute(`DELETE FROM USERS WHERE ID = :u`, { u: uuidToBuffer(u.id) });
      });
      for (const t of tables) {
        expect(
          await count(`SELECT COUNT(1) AS N FROM ${t} WHERE USER_ID = :u`, {
            u: uuidToBuffer(u.id),
          }),
          t,
        ).toBe(0);
      }
    });

    it('latencia: sync de 100 eventos fica abaixo de 500 ms p95 (criterio 9)', async () => {
      const { app } = await make({
        ...config.progress,
        syncPerUserPerMin: 1000,
        syncPerIpPerMin: 1000,
      });
      const u = await registerUser(app);
      const device = randomUUID();
      const times: number[] = [];
      for (let run = 0; run < 20; run++) {
        const events = Array.from({ length: 100 }, (_, i) =>
          lesson(
            device,
            {
              payload: {
                lessonId: 'u01.l04',
                exercisesTotal: 5,
                exercisesCorrect: 3,
                durationSeconds: 60,
              },
            },
            run * 100 + i + 1,
          ),
        );
        const t0 = performance.now();
        const res = await app.inject({
          method: 'POST',
          url: '/v1/sync',
          headers: u.bearer,
          payload: { deviceId: device, sentAt: new Date().toISOString(), events },
        });
        times.push(performance.now() - t0);
        expect(res.statusCode).toBe(200);
      }
      times.sort((x, y) => x - y);
      const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
      console.info(
        `sync 100 eventos: p50=${times[10]!.toFixed(0)}ms p95=${p95.toFixed(0)}ms max=${times.at(-1)!.toFixed(0)}ms`,
      );
      expect(p95).toBeLessThan(500);
      void hexToUuid;
    }, 120_000);
  });
});
