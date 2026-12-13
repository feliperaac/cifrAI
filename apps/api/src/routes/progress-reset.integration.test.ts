// Reset de progresso contra o PostgreSQL real (F1-26.3, ADR-0007). Roda so com RUN_DB_TESTS=1 E com as senhas do dono do schema
// e do back-office (PG_MIG_PASSWORD, PG_BACKOFFICE_PASSWORD): so existem no Postgres efemero de `pnpm validate --db`.
// Chama as funcoes bo_* de verdade (cada papel numa conexao propria, dados COMMITADOS) e o sync pelo ProgressService com o
// store PostgreSQL (papel cifrai_app). Usa so usuarios f1-26-3-*@example.invalid e um admin de teste, removidos no fim
// (as linhas de admin_audit_log sao imutaveis e ficam: so em banco efemero).
import { randomUUID } from 'node:crypto';
import type { AuthUser, SyncRequest } from '@cifrai/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { createPostgresDatabase, type Database } from '../db/postgres.js';
import { ProgressService } from '../progress/service.js';
import { createPostgresProgressStore } from '../repositories/progress-repository.js';
import { testCatalog } from '../test-support/test-catalog.js';

const enabled =
  process.env.RUN_DB_TESTS === '1' &&
  Boolean(process.env.PG_MIG_PASSWORD) &&
  Boolean(process.env.PG_BACKOFFICE_PASSWORD) &&
  Boolean(process.env.PG_BACKOFFICE_OPS_PASSWORD);

const EMAIL_PATTERN = 'f1-26-3-%@example.invalid';
const TZ = 'America/Rio_Branco';
const IP = '203.0.113.9';
const UA = 'progress-reset-test';
const REASON = 'chamado 4711: pedido do titular';
const HOUR = 3_600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!enabled)(
  'reset e desfazer de progresso (PostgreSQL real, funcoes bo_* e sync_*)',
  () => {
    let db: Database;
    let mig: pg.Client;
    let bo: pg.Client;
    let ops: pg.Client;
    let adminId: string;
    let sessionId: string;
    let service: ProgressService;
    let reqN = 0;
    const req = () => `f1-26-3-r${(reqN += 1)}`;

    const connect = async (user: string, password: string | undefined) => {
      const cfg = loadConfig(process.env).postgres;
      const c = new pg.Client({
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user,
        password,
      });
      await c.connect();
      return c;
    };
    const purge = () =>
      db.withTransaction(async (conn) => {
        await conn.query(`DELETE FROM users WHERE email LIKE $1`, [EMAIL_PATTERN]);
      });

    beforeAll(async () => {
      const config = loadConfig(process.env);
      db = createPostgresDatabase(config.postgres);
      mig = await connect('cifrai_mig', process.env.PG_MIG_PASSWORD);
      bo = await connect('cifrai_backoffice', process.env.PG_BACKOFFICE_PASSWORD);
      ops = await connect('cifrai_backoffice_ops', process.env.PG_BACKOFFICE_OPS_PASSWORD);
      await purge();
      service = new ProgressService({
        store: createPostgresProgressStore(db),
        catalog: testCatalog(),
        limits: { dailyEventQuota: 100_000 },
      });
      const email = `f1-26-3-admin-${randomUUID().slice(0, 8)}@example.invalid`;
      adminId = (
        await ops.query<{ id: string }>(
          `SELECT cifrai.bo_account_create($1, 'argon2-fake', $2) AS id`,
          [email, req()],
        )
      ).rows[0]!.id;
      await ops.query(`SELECT cifrai.bo_account_activate($1, $2, ARRAY[]::text[], $3)`, [
        adminId,
        Buffer.from('enc'),
        req(),
      ]);
      sessionId = randomUUID();
      const token = Buffer.from(
        randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
        'hex',
      ).subarray(0, 32);
      const created = await bo.query<{ r: { ok: boolean } }>(
        `SELECT cifrai.bo_session_create($1, $2, $3, $4, $5::inet, $6) AS r`,
        [adminId, sessionId, token, req(), IP, UA],
      );
      expect(created.rows[0]!.r.ok).toBe(true);
      await mig.query(`UPDATE admin_sessions SET stepup_at = now() WHERE id = $1`, [sessionId]);
    });

    afterAll(async () => {
      await purge();
      await mig.query(`DELETE FROM admin_accounts WHERE id = $1`, [adminId]);
      await Promise.all([mig.end(), bo.end(), ops.end()]);
      await db.close();
    });

    const newUser = async (): Promise<AuthUser> => {
      const email = `f1-26-3-${randomUUID().slice(0, 12)}@example.invalid`;
      const created = new Date(Date.now() - 90 * 24 * HOUR);
      const row = await db.withConnection(async (conn) => {
        const r = await conn.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, display_name, timezone, created_at)
         VALUES ($1, 'argon2-fake', NULL, $2, $3) RETURNING id`,
          [email, TZ, created],
        );
        return r.rows[0]!;
      });
      return {
        id: row.id,
        email,
        displayName: null,
        timezone: TZ,
        locale: 'pt-BR',
        leftHanded: false,
        createdAt: created.toISOString(),
      };
    };

    let seq = 0;
    const base = (deviceId: string, at: Date) => ({
      eventId: randomUUID(),
      schemaVersion: 1,
      contentVersion: 'dev',
      deviceId,
      clientSeq: (seq += 1),
      clientTs: at.toISOString(),
      clientTz: TZ,
    });
    const lesson = (d: string, lessonId: string, at: Date) => ({
      ...base(d, at),
      type: 'lesson.completed',
      payload: { lessonId, exercisesTotal: 5, exercisesCorrect: 4, durationSeconds: 100 },
    });
    const goal = (d: string, goalXp: number, at: Date) => ({
      ...base(d, at),
      type: 'daily_goal.set',
      payload: { goalXp },
    });
    const review = (d: string, cardId: string, grade: number, at: Date) => ({
      ...base(d, at),
      type: 'review.graded',
      payload: { cardId, grade },
    });
    const request = (deviceId: string, events: object[], progressEpoch?: number): SyncRequest => ({
      deviceId,
      sentAt: new Date().toISOString(),
      ...(progressEpoch === undefined ? {} : { progressEpoch }),
      events: events as SyncRequest['events'],
    });

    /** Projecoes e estado, sem versao/epoca (o reset e o desfazer os alteram de proposito). */
    const projectionOf = (userId: string) =>
      db.withConnection(async (conn) => {
        const q = async (sql: string) => (await conn.query(sql, [userId])).rows as unknown[];
        return {
          state: await q(
            `SELECT xp_total, streak_current, streak_best, streak_last_date, daily_goal_xp, rules_version
             FROM user_progress_state WHERE user_id = $1`,
          ),
          activity: await q(
            `SELECT local_date, xp, lessons_completed, goal_xp, goal_met, counts_for_streak
             FROM daily_activity WHERE user_id = $1 ORDER BY local_date`,
          ),
          lessons: await q(
            `SELECT lesson_id, completions, best_score, first_completed_at, last_completed_at
             FROM lesson_progress WHERE user_id = $1 ORDER BY lesson_id`,
          ),
          cards: await q(
            `SELECT card_id, easiness, interval_days, repetitions, due_at, last_reviewed_at
             FROM review_cards WHERE user_id = $1 ORDER BY card_id`,
          ),
        };
      });
    const logOf = (userId: string) =>
      mig
        .query<{ id: string; server_seq: number }>(
          `SELECT id, server_seq FROM progress_events WHERE user_id = $1 ORDER BY server_seq`,
          [userId],
        )
        .then((r) => r.rows);
    const resetState = (userId: string) =>
      db.withConnection(async (conn) => {
        const r = await conn.query<{
          progress_epoch: number;
          reset_cutoff: Date | null;
          rebuild_pending: boolean;
        }>(
          `SELECT progress_epoch, reset_cutoff, rebuild_pending FROM sync_get_reset_state($1::uuid)`,
          [userId],
        );
        return r.rows[0]!;
      });
    const boCall = async (
      fn: 'bo_reset_progress' | 'bo_undo_progress_reset',
      target: string | number,
    ) => {
      const r = await bo.query<{
        r: { ok: boolean; code?: string; reset_id?: number; progress_epoch?: number };
      }>(`SELECT cifrai.${fn}($1, $2, $3, $4, $5, $6::inet, $7) AS r`, [
        adminId,
        sessionId,
        target,
        REASON,
        req(),
        IP,
        UA,
      ]);
      return r.rows[0]!.r;
    };

    async function seed(user: AuthUser, n: number, devices: string[]) {
      const lessons = ['u01.l01', 'u01.l02', 'u01.l04', 'u01.l03'];
      const cards = ['chord.em', 'chord.am', 'chord.g7'];
      const events = Array.from({ length: n }, (_, i) => {
        const d = devices[i % devices.length]!;
        const at = new Date(Date.now() - (3 + ((i * 7) % 200)) * HOUR - i * 60_000);
        if (i % 7 === 3) return goal(d, [10, 20, 30, 50][i % 4]!, at);
        if (i % 3 === 1) return review(d, cards[i % 3]!, i % 6, at);
        return lesson(d, lessons[i % lessons.length]!, at);
      });
      // lotes por aparelho: o piso de tempo por aparelho depende da ordem de chegada
      for (const d of devices) {
        const mine = events.filter((e) => e.deviceId === d);
        for (let i = 0; i < mine.length; i += 5) {
          const out = await service.sync(user, request(d, mine.slice(i, i + 5)));
          expect(out.response.results.every((r) => r.status === 'accepted')).toBe(true);
        }
      }
    }

    it('propriedade: limpar e desfazer devolve o estado identico (rebuild na leitura de GET /v1/progress)', async () => {
      for (let run = 0; run < 4; run++) {
        const u = await newUser();
        await seed(u, 14 + run * 9, [randomUUID(), randomUUID()]);
        const before = await projectionOf(u.id);
        const logBefore = await logOf(u.id);
        expect((before.activity as unknown[]).length).toBeGreaterThan(0);

        const reset = await boCall('bo_reset_progress', u.id);
        expect(reset.ok).toBe(true);
        expect(reset.progress_epoch).toBe(1);
        const cleared = await projectionOf(u.id);
        expect(cleared.activity).toEqual([]);
        expect(cleared.lessons).toEqual([]);
        expect(cleared.cards).toEqual([]);
        expect(await logOf(u.id)).toEqual([]);
        const rs = await resetState(u.id);
        expect(rs).toMatchObject({ progress_epoch: 1, rebuild_pending: false });
        expect(rs.reset_cutoff).not.toBeNull();

        const undo = await boCall('bo_undo_progress_reset', reset.reset_id!);
        expect(undo.ok).toBe(true);
        expect(await resetState(u.id)).toMatchObject({
          progress_epoch: 2,
          rebuild_pending: true,
          reset_cutoff: null,
        });
        // o log voltou identico, com o server_seq original
        expect(await logOf(u.id)).toEqual(logBefore);

        const progress = await service.getProgress(u, { days: 90 });
        expect(progress.state.progressEpoch).toBe(2);
        expect((await resetState(u.id)).rebuild_pending).toBe(false);
        expect(await projectionOf(u.id), `rodada ${run}`).toEqual(before);
      }
    });

    it('o rebuild tambem roda no caminho do sync (evento novo depois do desfazer)', async () => {
      const u = await newUser();
      const device = randomUUID();
      await seed(u, 12, [device]);
      const before = await projectionOf(u.id);
      const reset = await boCall('bo_reset_progress', u.id);
      await boCall('bo_undo_progress_reset', reset.reset_id!);

      const out = await service.sync(u, request(device, [lesson(device, 'u01.l99', new Date())]));
      // l99 nao existe: UNKNOWN_CONTENT_REF, mas o lote abre a transacao e reconstroi antes de classificar
      expect(out.response.results[0]!.code).toBe('UNKNOWN_CONTENT_REF');
      expect((await resetState(u.id)).rebuild_pending).toBe(false);
      expect(out.response.state.progressEpoch).toBe(2);
      expect(await projectionOf(u.id)).toEqual(before);
    });

    it('cliente offline com epoca antiga: PROGRESS_RESET, eventos viram orfaos (nada se perde) e o desfazer os preserva', async () => {
      const u = await newUser();
      const device = randomUUID();
      await seed(u, 10, [device]);
      const reset = await boCall('bo_reset_progress', u.id);
      expect(reset.ok).toBe(true);

      const offline = [
        lesson(device, 'u01.l01', new Date(Date.now() - 60_000)),
        goal(device, 30, new Date(Date.now() - 30_000)),
      ];
      const out = await service.sync(u, request(device, offline, 0));
      expect(out.response.results.map((r) => [r.status, r.code])).toEqual([
        ['rejected', 'PROGRESS_RESET'],
        ['rejected', 'PROGRESS_RESET'],
      ]);
      expect(out.response.state).toMatchObject({ progressEpoch: 1, xpTotal: 0 });
      expect(out.stats.orphaned).toBe(2);
      expect(await logOf(u.id)).toEqual([]);

      const archived = await mig.query<{
        id: string;
        orphaned_by_reset: boolean;
        server_seq: number | null;
        reset_id: number;
      }>(
        `SELECT id, orphaned_by_reset, server_seq, reset_id FROM progress_events_archive
        WHERE user_id = $1 AND orphaned_by_reset ORDER BY id`,
        [u.id],
      );
      expect(archived.rows.map((r) => r.id).sort()).toEqual(offline.map((e) => e.eventId).sort());
      expect(
        archived.rows.every((r) => r.server_seq === null && Number(r.reset_id) === reset.reset_id),
      ).toBe(true);

      // reenvio: segue PROGRESS_RESET (ja arquivado), sem duplicar o arquivo
      const again = await service.sync(u, request(device, offline, 0));
      expect(again.response.results.every((r) => r.code === 'PROGRESS_RESET')).toBe(true);
      expect(again.stats.orphaned).toBe(0);

      // id arquivado pelo reset (evento do historico) tambem volta PROGRESS_RESET
      const historic = (
        await mig.query<{ id: string }>(
          `SELECT id FROM progress_events_archive WHERE user_id = $1 AND NOT orphaned_by_reset LIMIT 1`,
          [u.id],
        )
      ).rows[0]!.id;
      const probe = await service.sync(
        u,
        request(device, [{ ...lesson(device, 'u01.l01', new Date()), eventId: historic }], 1),
      );
      expect(probe.response.results[0]!.code).toBe('PROGRESS_RESET');

      // evento posterior ao reset, com a epoca atual: aceito
      await sleep(100);
      const fresh = await service.sync(
        u,
        request(device, [lesson(device, 'u01.l01', new Date())], 1),
      );
      expect(fresh.response.results[0]!.status).toBe('accepted');
      expect(fresh.response.state).toMatchObject({ progressEpoch: 1, xpTotal: 20 });

      // desfazer: os orfaos ficam no arquivo (conciliacao futura) e o evento novo continua no log
      const undo = await boCall('bo_undo_progress_reset', reset.reset_id!);
      expect(undo.ok).toBe(true);
      const orphansAfter = await mig.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM progress_events_archive WHERE user_id = $1 AND orphaned_by_reset`,
        [u.id],
      );
      expect(orphansAfter.rows[0]!.n).toBe(2);
      const progress = await service.getProgress(u, { days: 90 });
      expect(progress.state.progressEpoch).toBe(2);
      expect(progress.state.xpTotal).toBeGreaterThan(20);
    });
  },
);
