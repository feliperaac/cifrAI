// Integracao real contra o Oracle de dev (F1-08). Roda so com RUN_DB_TESTS=1 (ver docs/validacao.md):
//   docker compose -f compose.yaml -f compose.dev.yaml run --rm --no-deps -e RUN_DB_TESTS=1 api \
//     pnpm exec vitest run src/routes/progress.integration.test.ts
// Usa apenas usuarios f1-08-*@example.invalid e os remove (ON DELETE CASCADE) antes e depois.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isUniqueViolation, mapOracleError } from '../db/errors.js';
import { AppError } from '../errors.js';
import { duplicateIndexesFromBatchErrors } from '../repositories/progress-repository.js';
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

    it('corrida real na PK entre usuarios: um aceita, o outro EVENT_ID_CONFLICT (indistinguivel de conflito de hash), sem 500', async () => {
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
      expect(codes.sort()).toEqual(['EVENT_ID_CONFLICT', 'accepted']);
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

    it('leituras por janela no Oracle: ultima meta antes da janela, progresso da licao, claims e cota diaria', async () => {
      const { app, clock } = await make();
      const u = await registerUser(app);
      // a conta acabou de nascer: avanca o relogio do servidor para haver dias anteriores validos
      clock.offsetMs = 10 * 86_400_000;
      const serverNow = () => Date.now() + clock.offsetMs;
      const device = randomUUID();
      const send = (events: unknown[], guestId?: string) =>
        app.inject({
          method: 'POST',
          url: '/v1/sync',
          headers: u.bearer,
          payload: {
            deviceId: device,
            sentAt: new Date(serverNow()).toISOString(),
            ...(guestId ? { guestClaim: { guestId } } : {}),
            events,
          },
        });
      const at = (ago: number) => new Date(serverNow() - ago * 86_400_000).toISOString();
      const goal = (goalXp: number, seq: number, ago: number) =>
        lesson(device, { type: 'daily_goal.set', payload: { goalXp }, clientTs: at(ago) }, seq);
      expect((await send([goal(50, 1, 4), goal(10, 2, 3)])).statusCode).toBe(200);
      const store = createOracleProgressStore(db);
      const read = async (from: string) =>
        (await store.transaction((tx) => tx.goalEvents(u.id, from)))
          .map((g) => [g.localDate, g.goalXp] as const)
          .sort();
      const day = (ago: number) =>
        new Date(serverNow() - ago * 86_400_000 - 5 * 3600_000).toISOString().slice(0, 10);
      // de -2 em diante nao ha meta na janela: so a ULTIMA anterior (10) vem como linha de base
      expect(await read(day(2))).toEqual([[day(3), 10]]);
      // a janela abrange as duas: ambas voltam, sem linha de base duplicada
      expect(await read(day(4))).toEqual([
        [day(4), 50],
        [day(3), 10],
      ]);
      // data no futuro distante: so a canonica-ultima de todas
      expect(await read('9999-12-31')).toEqual([[day(3), 10]]);

      const l = (seq: number) => lesson(device, { clientTs: at(0.01) }, seq);
      expect((await send([l(3), l(4)], randomUUID())).statusCode).toBe(200);
      const progress = await store.transaction((tx) =>
        tx.lessonProgress(u.id, ['u01.l01', 'u01.l02']),
      );
      expect(progress).toHaveLength(1);
      expect(progress[0]).toMatchObject({ lessonId: 'u01.l01', completions: 2, bestScore: 100 });
      expect(await store.transaction((tx) => tx.countGuestClaims(u.id))).toBe(1);
      const dayStart = new Date(Math.floor(serverNow() / 86_400_000) * 86_400_000);
      expect(await store.transaction((tx) => tx.countEventsReceivedSince(u.id, dayStart))).toBe(4);
      expect(
        await store.transaction((tx) =>
          tx.countEventsReceivedSince(u.id, new Date(dayStart.getTime() + 86_400_000)),
        ),
      ).toBe(0);
      const guestId = await db.withConnection(async (conn) => {
        const r = await conn.execute<{ G: string }>(
          `SELECT RAWTOHEX(GUEST_ID) AS G FROM GUEST_CLAIMS WHERE USER_ID = :u`,
          { u: uuidToBuffer(u.id) },
        );
        return hexToUuid(r.rows![0]!.G);
      });
      const claim = await store.transaction((tx) => tx.findGuestClaim(guestId));
      expect(claim?.userId).toBe(u.id);
      expect(Math.abs(serverNow() - claim!.claimedAt.getTime())).toBeLessThan(60_000);
    });

    it('revisao no Oracle: REVIEW_CARDS projetado por replay local, dueCards ordenado e plano usa IX_REVIEW_CARDS_USER_DUE', async () => {
      const { app, clock } = await make();
      const u = await registerUser(app);
      clock.offsetMs = 10 * 86_400_000;
      const serverNow = () => Date.now() + clock.offsetMs;
      const ago = (days: number) => new Date(serverNow() - days * 86_400_000).toISOString();
      const send = (device: string, events: unknown[]) =>
        app.inject({
          method: 'POST',
          url: '/v1/sync',
          headers: u.bearer,
          payload: { deviceId: device, sentAt: new Date(serverNow()).toISOString(), events },
        });
      const grade = (device: string, cardId: string, g: number, days: number, seq: number) =>
        lesson(
          device,
          { type: 'review.graded', payload: { cardId, grade: g }, clientTs: ago(days) },
          seq,
        );
      // chord.em chega fora de ordem em dois lotes (aparelhos distintos); chord.am vence antes
      const d1 = randomUUID();
      const d2 = randomUUID();
      expect(
        (await send(d1, [grade(d1, 'chord.em', 5, 1, 1), grade(d1, 'chord.am', 2, 5, 2)]))
          .statusCode,
      ).toBe(200);
      expect((await send(d2, [grade(d2, 'chord.em', 1, 3, 1)])).statusCode).toBe(200);

      const store = createOracleProgressStore(db);
      const rows = await db.withConnection(async (conn) => {
        const r = await conn.execute<{
          CARD_ID: string;
          EASINESS: number;
          INTERVAL_DAYS: number;
          REPETITIONS: number;
        }>(
          `SELECT CARD_ID, EASINESS, INTERVAL_DAYS, REPETITIONS FROM REVIEW_CARDS
            WHERE USER_ID = :u ORDER BY CARD_ID`,
          { u: uuidToBuffer(u.id) },
        );
        return r.rows!;
      });
      // chord.em em ordem canonica: 1 (erro) em -3d, depois 5 em -1d -> repeticao 1, facilidade 2,6
      expect(rows).toEqual([
        { CARD_ID: 'chord.am', EASINESS: 2.5, INTERVAL_DAYS: 1, REPETITIONS: 0 },
        { CARD_ID: 'chord.em', EASINESS: 2.6, INTERVAL_DAYS: 1, REPETITIONS: 1 },
      ]);
      const due = await store.dueCards(u.id, new Date(serverNow()), 1);
      expect(due.dueCount).toBe(2);
      expect(due.cards.map((c) => c.cardId)).toEqual(['chord.am']);
      const http = await app.inject({
        method: 'GET',
        url: '/v1/review/due?limit=50',
        headers: u.bearer,
      });
      expect(http.statusCode).toBe(200);
      expect(http.json().cards.map((c: { cardId: string }) => c.cardId)).toEqual([
        'chord.am',
        'chord.em',
      ]);

      // plano de execucao: faixa de indice por (USER_ID, DUE_AT), sem TABLE ACCESS FULL
      const plan = await db.withConnection(async (conn) => {
        await conn.execute(
          `EXPLAIN PLAN FOR SELECT CARD_ID, DUE_AT FROM REVIEW_CARDS
            WHERE USER_ID = :id AND DUE_AT <= :now ORDER BY DUE_AT FETCH FIRST :n ROWS ONLY`,
          { id: uuidToBuffer(u.id), now: new Date(), n: 20 },
        );
        const r = await conn.execute<{ P: string }>(
          `SELECT PLAN_TABLE_OUTPUT AS P FROM TABLE(DBMS_XPLAN.DISPLAY())`,
        );
        return r.rows!.map((x) => x.P).join('\n');
      });
      expect(plan).toContain('IX_REVIEW_CARDS_USER_DUE');
      expect(plan).not.toContain('TABLE ACCESS FULL');
    });

    it('ORA-00060 real (deadlock entre duas transacoes) vira 503 DB_BUSY; ORA-00001 de outra constraint nao e corrida de PK', async () => {
      const { app } = await make();
      const a = await registerUser(app);
      const b = await registerUser(app);
      for (const u of [a, b]) {
        await app.inject({
          method: 'POST',
          url: '/v1/sync',
          headers: u.bearer,
          payload: {
            deviceId: randomUUID(),
            sentAt: new Date().toISOString(),
            events: [lesson(randomUUID(), {}, 1)],
          },
        });
      }
      const lockRow = (
        conn: Parameters<Parameters<Database['withTransaction']>[0]>[0],
        id: string,
      ) =>
        conn.execute(`SELECT 1 FROM USER_PROGRESS_STATE WHERE USER_ID = :u FOR UPDATE`, {
          u: uuidToBuffer(id),
        });
      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const worker = (first: string, second: string) =>
        db
          .withTransaction(async (conn) => {
            await lockRow(conn, first);
            await pause(800);
            await lockRow(conn, second);
          })
          .then(
            () => undefined,
            (err: unknown) => err,
          );
      const outcomes = await Promise.all([worker(a.id, b.id), worker(b.id, a.id)]);
      const failures = outcomes.filter((o) => o !== undefined);
      expect(failures).toHaveLength(1);
      expect((failures[0] as { errorNum?: number }).errorNum).toBe(60);
      const mapped = mapOracleError(failures[0]) as AppError;
      expect([mapped.statusCode, mapped.code, mapped.retryAfterSeconds]).toEqual([
        503,
        'DB_BUSY',
        1,
      ]);

      // ORA-00001 real de GUEST_CLAIMS: nao e a PK do log, nem para isUniqueViolation nem para batchErrors
      const guest = randomUUID();
      const insertClaim = () =>
        db.withTransaction(async (conn) => {
          await conn.execute(`INSERT INTO GUEST_CLAIMS (GUEST_ID, USER_ID) VALUES (:g, :u)`, {
            g: uuidToBuffer(guest),
            u: uuidToBuffer(a.id),
          });
        });
      await insertClaim();
      const dup = await insertClaim().then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(isUniqueViolation(dup, 'PK_GUEST_CLAIMS')).toBe(true);
      expect(isUniqueViolation(dup, 'PK_PROGRESS_EVENTS')).toBe(false);
      expect(() =>
        duplicateIndexesFromBatchErrors([{ message: (dup as Error).message, offset: 0 }]),
      ).toThrow('ORA-00001');
    }, 30_000);

    it('latencia: sync de 100 eventos fica abaixo de 500 ms p95 (criterio 9)', async () => {
      const { app } = await make({
        ...config.progress,
        syncPerUserPerMin: 1000,
        syncPerIpPerMin: 1000,
        dailyEventQuota: 1_000_000,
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
