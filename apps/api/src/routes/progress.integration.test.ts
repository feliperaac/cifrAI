// Integracao real contra o PostgreSQL (F1-08, ADR-0005). Roda so com RUN_DB_TESTS=1 (ver docs/validacao.md):
//   RUN_DB_TESTS=1 PG_HOST=... PG_PORT=... PG_PASSWORD=... pnpm --filter api exec vitest run src/routes/progress.integration.test.ts
// Usa apenas usuarios f1-08-*@example.invalid e os remove (ON DELETE CASCADE) antes e depois.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { PASSWORD, collectingStream } from '../test-support/auth-http-suite.js';
import { loadConfig } from '../config.js';
import { isUniqueViolation, mapDatabaseError } from '../db/errors.js';
import { createPostgresDatabase, type Database } from '../db/postgres.js';
import { AppError } from '../errors.js';
import { createPostgresProgressStore } from '../repositories/progress-repository.js';
import {
  defineProgressHttpSuite,
  PROGRESS_EMAIL_PATTERN,
} from '../test-support/progress-http-suite.js';
import { testCatalog } from '../test-support/test-catalog.js';

const enabled = process.env.RUN_DB_TESTS === '1';

describe.skipIf(!enabled)('rotas /v1/sync e /v1/progress (PostgreSQL real)', () => {
  let db: Database;
  let config: ReturnType<typeof loadConfig>;

  const purge = () =>
    db.withTransaction(async (conn) => {
      await conn.query(`DELETE FROM users WHERE email LIKE $1`, [PROGRESS_EMAIL_PATTERN]);
    });
  const count = (sql: string, binds: unknown[] = []) =>
    db.withConnection(async (conn) => {
      const r = await conn.query<{ n: number }>(sql, binds);
      return r.rows[0]!.n;
    });

  beforeAll(async () => {
    config = loadConfig(process.env);
    db = createPostgresDatabase(config.postgres);
    await purge();
  });
  afterAll(async () => {
    await purge();
    expect(
      await count(`SELECT count(*) AS n FROM users WHERE email LIKE $1`, [PROGRESS_EMAIL_PATTERN]),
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
        googlePerIp: { max: 1000, windowMs: 60_000 },
        providersPerIp: { max: 1000, windowMs: 60_000 },
        loginFailuresPerEmail: { max: 1000, windowMs: 60_000 },
      },
      logStream: log.stream,
    });
    return {
      app,
      logs: log.text,
      clock,
      eventCount: (userId: string) =>
        count(`SELECT count(*) AS n FROM progress_events WHERE user_id = $1`, [userId]),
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
          birthDate: '1990-01-15',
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
    const syncOf = (
      app: Awaited<ReturnType<typeof make>>['app'],
      u: { bearer: Record<string, string> },
      device: string,
      events: unknown[],
      extra: Record<string, unknown> = {},
    ) =>
      app.inject({
        method: 'POST',
        url: '/v1/sync',
        headers: u.bearer,
        payload: { deviceId: device, sentAt: new Date().toISOString(), events, ...extra },
      });

    it('grava o log e as projecoes: hash de 32 bytes, local_date, late, sync_devices e estado', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      const e = lesson(device);
      const res = await syncOf(app, u, device, [e]);
      expect(res.statusCode).toBe(200);
      const row = await db.withConnection(async (conn) => {
        const r = await conn.query<{
          len: number;
          local_date: string;
          late: boolean;
          subject_key: string;
          server_seq: number;
          guest_id: string | null;
          payload: string;
        }>(
          `SELECT octet_length(payload_hash) AS len, local_date, late, subject_key, server_seq, guest_id, payload
             FROM progress_events WHERE id = $1`,
          [e.eventId],
        );
        return r.rows[0]!;
      });
      expect(row).toMatchObject({ len: 32, late: false, subject_key: 'u01.l01', guest_id: null });
      expect(row.local_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof row.server_seq).toBe('number');
      expect(row.server_seq).toBeGreaterThan(0);
      // o payload e gravado como texto exato (nao jsonb): mesma string que foi hasheada
      expect(row.payload).toBe(JSON.stringify(e.payload));
      expect(
        await count(
          `SELECT count(*) AS n FROM sync_devices WHERE user_id = $1 AND last_client_seq = 1`,
          [u.id],
        ),
      ).toBe(1);
      const st = await db.withConnection(async (conn) => {
        const r = await conn.query<{
          xp: number;
          v: number;
          best: number;
          last: string;
        }>(
          `SELECT xp_total AS xp, state_version AS v, streak_best AS best, streak_last_date AS last
             FROM user_progress_state WHERE user_id = $1`,
          [u.id],
        );
        return r.rows[0]!;
      });
      expect(st).toMatchObject({ xp: 20, v: 1, best: 1, last: row.local_date });
    });

    it('corrida real na PK entre usuarios: um aceita, o outro EVENT_ID_CONFLICT (indistinguivel de conflito de hash), sem 500', async () => {
      const { app } = await make();
      const a = await registerUser(app);
      const b = await registerUser(app);
      // varias rodadas: o intervalo da corrida e curto e uma unica rodada poderia passar por acaso
      for (let round = 0; round < 8; round++) {
        const deviceA = randomUUID();
        const deviceB = randomUUID();
        const shared = randomUUID();
        const send = (u: typeof a, device: string) =>
          syncOf(app, u, device, [lesson(device, { eventId: shared }, round + 1)]);
        const [ra, rb] = await Promise.all([send(a, deviceA), send(b, deviceB)]);
        expect([ra.statusCode, rb.statusCode], `rodada ${round}`).toEqual([200, 200]);
        const codes = [ra, rb].map((r) => r.json().results[0].code ?? r.json().results[0].status);
        expect(codes.sort()).toEqual(['EVENT_ID_CONFLICT', 'accepted']);
        expect(
          await count(`SELECT count(*) AS n FROM progress_events WHERE id = $1`, [shared]),
        ).toBe(1);
        // o dono da linha e quem foi aceito; o perdedor nao alterou o dono
        const owner = await db.withConnection(async (conn) => {
          const r = await conn.query<{ user_id: string }>(
            `SELECT user_id FROM progress_events WHERE id = $1`,
            [shared],
          );
          return r.rows[0]!.user_id;
        });
        const winner = ra.json().results[0].status === 'accepted' ? a : b;
        expect(owner).toBe(winner.id);
      }
    }, 30_000);

    it('lotes cruzados em ordem inversa (mesmos ids, dois usuarios) nao geram deadlock nem 500', async () => {
      const { app } = await make();
      const a = await registerUser(app);
      const b = await registerUser(app);
      const ids = Array.from({ length: 6 }, () => randomUUID());
      const deviceA = randomUUID();
      const deviceB = randomUUID();
      const batch = (device: string, order: string[]) =>
        order.map((id, i) => lesson(device, { eventId: id }, i + 1));
      const [ra, rb] = await Promise.all([
        syncOf(app, a, deviceA, batch(deviceA, ids)),
        syncOf(app, b, deviceB, batch(deviceB, [...ids].reverse())),
      ]);
      expect([ra.statusCode, rb.statusCode]).toEqual([200, 200]);
      const statuses = [...ra.json().results, ...rb.json().results].map(
        (r: { status: string; code?: string }) => r.code ?? r.status,
      );
      expect(statuses.filter((s) => s === 'accepted')).toHaveLength(ids.length);
      expect(statuses.filter((s) => s === 'EVENT_ID_CONFLICT')).toHaveLength(ids.length);
      expect(
        await count(`SELECT count(*) AS n FROM progress_events WHERE id = ANY($1::uuid[])`, [ids]),
      ).toBe(ids.length);
    });

    it('reenvio x3 do mesmo lote e idempotente: mesmas linhas, mesmo XP, mesmo estado', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      const events = [
        lesson(device, {}, 1),
        lesson(
          device,
          {
            payload: {
              lessonId: 'u01.l02',
              exercisesTotal: 4,
              exercisesCorrect: 4,
              durationSeconds: 80,
            },
          },
          2,
        ),
        lesson(device, { type: 'daily_goal.set', payload: { goalXp: 30 } }, 3),
      ];
      const snapshot = async () => {
        const [events_, devices, days, lessons, state] = await Promise.all([
          count(`SELECT count(*) AS n FROM progress_events WHERE user_id = $1`, [u.id]),
          count(`SELECT count(*) AS n FROM sync_devices WHERE user_id = $1`, [u.id]),
          count(`SELECT count(*) AS n FROM daily_activity WHERE user_id = $1`, [u.id]),
          count(`SELECT sum(completions) AS n FROM lesson_progress WHERE user_id = $1`, [u.id]),
          db.withConnection(async (conn) => {
            const r = await conn.query(
              `SELECT xp_total, streak_current, streak_best, state_version, daily_goal_xp
                 FROM user_progress_state WHERE user_id = $1`,
              [u.id],
            );
            return r.rows[0];
          }),
        ]);
        return { events: events_, devices, days, lessons, state };
      };
      const first = await syncOf(app, u, device, events);
      expect(first.statusCode).toBe(200);
      expect(first.json().results.map((r: { status: string }) => r.status)).toEqual([
        'accepted',
        'accepted',
        'accepted',
      ]);
      const after1 = await snapshot();
      expect(after1.events).toBe(3);
      for (let i = 0; i < 2; i++) {
        const again = await syncOf(app, u, device, events);
        expect(again.statusCode).toBe(200);
        expect(again.json().results.map((r: { status: string }) => r.status)).toEqual([
          'duplicate',
          'duplicate',
          'duplicate',
        ]);
        expect(again.json().state.xpTotal).toBe(first.json().state.xpTotal);
      }
      expect(await snapshot()).toEqual(after1);
    });

    it('NUL (U+0000) no evento: 400 e nada gravado (o Postgres recusaria com 22021)', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      const bad = lesson(device, { contentVersion: 'dev\u0000x' });
      const res = await syncOf(app, u, device, [bad]);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
      expect(
        await count(`SELECT count(*) AS n FROM progress_events WHERE id = $1`, [bad.eventId]),
      ).toBe(0);
    });

    it('payload com barra+u0000 literal (texto, nao NUL) e aceito e gravado intacto', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      const e = lesson(device, { contentVersion: 'v\\u0000x' });
      const res = await syncOf(app, u, device, [e]);
      expect(res.statusCode).toBe(200);
      expect(res.json().results[0].status).toBe('accepted');
      expect(
        await count(
          `SELECT count(*) AS n FROM progress_events WHERE id = $1 AND content_version = $2`,
          [e.eventId, 'v\\u0000x'],
        ),
      ).toBe(1);
    });

    it('insertEvents com id ja existente: id ausente do RETURNING vira indice duplicado, sem alterar o dono', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const other = await registerUser(app);
      const device = randomUUID();
      const e = lesson(device);
      await syncOf(app, u, device, [e]);
      const base = {
        userId: other.id,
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
      const fresh = randomUUID();
      const result = await createPostgresProgressStore(db).transaction((tx) =>
        tx.insertEvents([
          { ...base, id: fresh },
          // maiusculas: o id e normalizado e continua sendo o mesmo evento do outro usuario
          { ...base, id: e.eventId.toUpperCase() },
        ]),
      );
      expect(result.duplicateIndexes).toEqual([1]);
      const owner = await db.withConnection(async (conn) => {
        const r = await conn.query<{ user_id: string }>(
          `SELECT user_id FROM progress_events WHERE id = $1`,
          [e.eventId],
        );
        return r.rows[0]!.user_id;
      });
      expect(owner).toBe(u.id);
      expect(await count(`SELECT count(*) AS n FROM progress_events WHERE id = $1`, [fresh])).toBe(
        1,
      );
    });

    it('excluir o usuario apaga linhas nas tabelas de progresso (ON DELETE CASCADE)', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      const guestId = randomUUID();
      await syncOf(app, u, device, [lesson(device)], { guestClaim: { guestId } });
      const tables = [
        'progress_events',
        'sync_devices',
        'user_progress_state',
        'daily_activity',
        'lesson_progress',
        'guest_claims',
      ];
      for (const t of tables) {
        expect(
          await count(`SELECT count(*) AS n FROM ${t} WHERE user_id = $1`, [u.id]),
          t,
        ).toBeGreaterThan(0);
      }
      await db.withTransaction(async (conn) => {
        await conn.query(`DELETE FROM users WHERE id = $1`, [u.id]);
      });
      for (const t of tables) {
        expect(await count(`SELECT count(*) AS n FROM ${t} WHERE user_id = $1`, [u.id]), t).toBe(0);
      }
    });

    it('o papel da aplicacao nao altera nem apaga o log (UPDATE/DELETE em progress_events negados)', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      const e = lesson(device);
      await syncOf(app, u, device, [e]);
      for (const sql of [
        `UPDATE progress_events SET late = true WHERE id = $1`,
        `DELETE FROM progress_events WHERE id = $1`,
      ]) {
        const err = await db
          .withTransaction((conn) => conn.query(sql, [e.eventId]))
          .then(
            () => undefined,
            (x: unknown) => x,
          );
        expect((err as { code?: string }).code, sql).toBe('42501');
      }
    });

    it('leituras por janela: ultima meta antes da janela, progresso da licao, claims e cota diaria', async () => {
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
      const store = createPostgresProgressStore(db);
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
        const r = await conn.query<{ guest_id: string }>(
          `SELECT guest_id FROM guest_claims WHERE user_id = $1`,
          [u.id],
        );
        return r.rows[0]!.guest_id;
      });
      const claim = await store.transaction((tx) => tx.findGuestClaim(guestId));
      expect(claim?.userId).toBe(u.id);
      expect(Math.abs(serverNow() - claim!.claimedAt.getTime())).toBeLessThan(60_000);
    });

    it('revisao: review_cards projetado por replay local, dueCards ordenado e o plano usa ix_review_cards_user_due', async () => {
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

      const store = createPostgresProgressStore(db);
      const rows = await db.withConnection(async (conn) => {
        const r = await conn.query<{
          card_id: string;
          easiness: number;
          interval_days: number;
          repetitions: number;
        }>(
          `SELECT card_id, easiness, interval_days, repetitions FROM review_cards
            WHERE user_id = $1 ORDER BY card_id`,
          [u.id],
        );
        return r.rows;
      });
      // chord.em em ordem canonica: 1 (erro) em -3d, depois 5 em -1d -> repeticao 1, facilidade 2,6
      // (numeric(4,2) volta como number pelo parser 1700, nao como string)
      expect(rows).toEqual([
        { card_id: 'chord.am', easiness: 2.5, interval_days: 1, repetitions: 0 },
        { card_id: 'chord.em', easiness: 2.6, interval_days: 1, repetitions: 1 },
      ]);
      const due = await store.dueCards(u.id, new Date(serverNow()), 1);
      expect(due.dueCount).toBe(2);
      expect(due.cards.map((c) => c.cardId)).toEqual(['chord.am']);
      expect(typeof due.cards[0]!.easiness).toBe('number');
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

      // plano: com poucas linhas o planejador prefere Seq Scan; desligar o seqscan prova que o indice serve a consulta
      const plan = await db.withTransaction(async (conn) => {
        await conn.query(`SET LOCAL enable_seqscan = off`);
        const r = await conn.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT card_id, due_at FROM review_cards
            WHERE user_id = $1 AND due_at <= $2 ORDER BY due_at, card_id LIMIT $3`,
          [u.id, new Date(), 20],
        );
        return r.rows.map((x) => x['QUERY PLAN']).join('\n');
      });
      expect(plan).toContain('ix_review_cards_user_due');
    });

    it('40P01 real (deadlock entre duas transacoes) vira 503 DB_BUSY; 23505 de outra constraint nao e a PK do log', async () => {
      const { app } = await make();
      const a = await registerUser(app);
      const b = await registerUser(app);
      for (const u of [a, b]) {
        const device = randomUUID();
        await syncOf(app, u, device, [lesson(device, {}, 1)]);
      }
      const lockRow = (
        conn: Parameters<Parameters<Database['withTransaction']>[0]>[0],
        id: string,
      ) => conn.query(`SELECT 1 FROM user_progress_state WHERE user_id = $1 FOR UPDATE`, [id]);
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
      expect((failures[0] as { code?: string }).code).toBe('40P01');
      const mapped = mapDatabaseError(failures[0]) as AppError;
      expect([mapped.statusCode, mapped.code, mapped.retryAfterSeconds]).toEqual([
        503,
        'DB_BUSY',
        1,
      ]);

      // 23505 real de guest_claims: nao e a PK do log
      const guest = randomUUID();
      const insertClaim = () =>
        db.withTransaction(async (conn) => {
          await conn.query(`INSERT INTO guest_claims (guest_id, user_id) VALUES ($1, $2)`, [
            guest,
            a.id,
          ]);
        });
      await insertClaim();
      const dup = await insertClaim().then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(isUniqueViolation(dup, 'pk_guest_claims')).toBe(true);
      expect(isUniqueViolation(dup, 'pk_progress_events')).toBe(false);
    }, 30_000);

    it('lock_timeout do papel (55P03) vira 503 DB_BUSY em vez de pendurar a requisicao', async () => {
      const { app } = await make();
      const u = await registerUser(app);
      const device = randomUUID();
      await syncOf(app, u, device, [lesson(device, {}, 1)]);
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const ready = new Promise<void>((r) => (locked = r));
      const holder = db.withTransaction(async (conn) => {
        await conn.query(`SELECT 1 FROM user_progress_state WHERE user_id = $1 FOR UPDATE`, [u.id]);
        locked();
        await held;
      });
      await ready;
      try {
        // NOWAIT prova o mapeamento sem depender dos 5 s do lock_timeout do papel
        const err = await db
          .withTransaction((conn) =>
            conn.query(`SELECT 1 FROM user_progress_state WHERE user_id = $1 FOR UPDATE NOWAIT`, [
              u.id,
            ]),
          )
          .then(
            () => undefined,
            (x: unknown) => x,
          );
        expect((err as { code?: string }).code).toBe('55P03');
        expect(mapDatabaseError(err)).toMatchObject({ statusCode: 503, code: 'DB_BUSY' });
      } finally {
        release();
        await holder;
      }
    });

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
        const res = await syncOf(app, u, device, events);
        times.push(performance.now() - t0);
        expect(res.statusCode).toBe(200);
      }
      times.sort((x, y) => x - y);
      const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
      console.info(
        `sync 100 eventos: p50=${times[10]!.toFixed(0)}ms p95=${p95.toFixed(0)}ms max=${times.at(-1)!.toFixed(0)}ms`,
      );
      expect(p95).toBeLessThan(500);
    }, 120_000);
  });
});
