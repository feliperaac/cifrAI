// F1-26.6f contra o PostgreSQL real: agendador (lock advisory, exclusao vencida, purga), reset-totp, verify-audit e
// reapply-deletions (V020) com o papel cifrai_backoffice_ops (funcoes so-CLI) e cifrai_backoffice (leituras/agendador). Roda so com RUN_DB_TESTS=1 E
// PG_MIG_PASSWORD, PG_BACKOFFICE_PASSWORD e PG_BACKOFFICE_OPS_PASSWORD
// (Postgres efemero de `pnpm validate --db`). Dados: so f1-26-6f-*@example.invalid, removidos no fim (admin_audit_log e
// deletion_ledger sao append-only e ficam: so em banco efemero). A adulteracao da cadeia roda numa transacao que sofre ROLLBACK.
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccountDeletionExecutor, deletionHmac } from '../account/executor.js';
import { openSecret } from '../admin/seal.js';
import { hotp, totpStep } from '../admin/totp.js';
import type { PasswordHasher } from '../auth/password.js';
import { loadConfig } from '../config.js';
import { createPostgresDatabase, type Database } from '../db/postgres.js';
import { createPostgresDeletionExecutionStore } from '../repositories/account-repository.js';
import { createPostgresAdminOpsStore } from '../repositories/admin-ops-repository.js';
import { createPostgresAdminStore } from '../repositories/admin-repository.js';
import {
  createPostgresJobLock,
  createPostgresLogPurger,
} from '../repositories/scheduler-repository.js';
import { deletionsJob, purgeJob } from '../scheduler/jobs.js';
import { Scheduler } from '../scheduler/scheduler.js';
import type { BootstrapIo } from './bootstrap.js';
import { reapplyDeletions, runResetTotp, runVerifyAudit } from './ops.js';

const enabled =
  process.env.RUN_DB_TESTS === '1' &&
  Boolean(process.env.PG_MIG_PASSWORD) &&
  Boolean(process.env.PG_BACKOFFICE_PASSWORD) &&
  Boolean(process.env.PG_BACKOFFICE_OPS_PASSWORD) &&
  Boolean(process.env.PG_SCHEDULER_PASSWORD);

const USER_PATTERN = 'f1-26-6f-u-%@example.invalid';
const ADMIN_PATTERN = 'f1-26-6f-adm-%@example.invalid';
const KEY = { secret: randomBytes(32), version: 61 };
const hasher: PasswordHasher = {
  hash: async (p) => `h$${p}`,
  verify: async (h, p) => h === `h$${p}`,
  verifyDummy: async () => {},
};
const silent = { info: () => {}, warn: () => {} };

function base32Decode(s: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let val = 0;
  const out: number[] = [];
  for (const ch of s) {
    val = (val << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

describe.skipIf(!enabled)('rotinas operacionais do back-office (PostgreSQL real)', () => {
  let boDb: Database;
  let schDb: Database;
  let opsDb: Database;
  let appDb: Database;
  let mig: pg.Client;
  const ops = () => createPostgresAdminOpsStore(opsDb, boDb);
  const n = async (sql: string, params: unknown[] = []) =>
    Number(((await mig.query(sql, params)).rows[0] as { n: string }).n);
  const mkUser = async (id: string = randomUUID()) => {
    await mig.query(
      `INSERT INTO users (id, email, password_hash) VALUES ($1::uuid, $2, 'argon2-fake')`,
      [id, `f1-26-6f-u-${id}@example.invalid`],
    );
    return id;
  };
  const mkAdmin = async (opts: { activated?: boolean; disabled?: boolean } = {}) => {
    const id = randomUUID();
    await mig.query(
      `INSERT INTO admin_accounts (id, email, password_hash, totp_secret_enc, activated_at, disabled_at, totp_last_step)
       VALUES ($1::uuid, $2, 'x', $3::bytea, $4, $5, 123)`,
      [
        id,
        `f1-26-6f-adm-${id}@example.invalid`,
        Buffer.from('segredo-antigo'),
        opts.activated === false ? null : new Date(),
        opts.disabled ? new Date() : null,
      ],
    );
    return id;
  };
  const purge = async () => {
    const ids = `SELECT id FROM users WHERE email LIKE '${USER_PATTERN}'`;
    await mig.query(`DELETE FROM user_auth_events WHERE user_id IN (${ids})`);
    await mig.query(`DELETE FROM sync_batches WHERE user_id IN (${ids})`);
    await mig.query(`DELETE FROM users WHERE email LIKE $1`, [USER_PATTERN]);
    await mig.query(`DELETE FROM admin_accounts WHERE email LIKE $1`, [ADMIN_PATTERN]);
  };

  beforeAll(async () => {
    const config = loadConfig(process.env);
    const bo = {
      ...config.postgres,
      connectionString: undefined,
      user: 'cifrai_backoffice',
      password: process.env.PG_BACKOFFICE_PASSWORD,
    };
    boDb = createPostgresDatabase({ ...bo, poolMax: 4 });
    // N1: o agendador roda no papel proprio (V022), com 4 conexoes (B9)
    schDb = createPostgresDatabase({
      ...bo,
      user: 'cifrai_scheduler',
      password: process.env.PG_SCHEDULER_PASSWORD,
      poolMax: 4,
    });
    opsDb = createPostgresDatabase({
      ...bo,
      user: 'cifrai_backoffice_ops',
      password: process.env.PG_BACKOFFICE_OPS_PASSWORD,
      poolMax: 2,
    });
    appDb = createPostgresDatabase(config.postgres);
    mig = new pg.Client({
      host: config.postgres.host,
      port: config.postgres.port,
      database: config.postgres.database,
      user: 'cifrai_mig',
      password: process.env.PG_MIG_PASSWORD,
    });
    await mig.connect();
    await purge();
  });
  afterAll(async () => {
    await purge();
    await mig.end();
    await boDb.close();
    await schDb.close();
    await opsDb.close();
    await appDb.close();
  });

  describe('agendador', () => {
    it('lock advisory: segunda execucao concorrente pula, depois de liberar roda de novo', async () => {
      const lock = createPostgresJobLock(schDb);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let inside!: () => void;
      const entered = new Promise<void>((r) => (inside = r));
      const first = lock('purge_logs', async () => {
        inside();
        await gate;
      });
      await entered;
      let ranSecond = false;
      expect(await lock('purge_logs', async () => void (ranSecond = true))).toBe(false);
      expect(ranSecond).toBe(false);
      // outra tarefa tem outra chave
      expect(await lock('deletions', async () => {})).toBe(true);
      release();
      expect(await first).toBe(true);
      expect(await lock('purge_logs', async () => void (ranSecond = true))).toBe(true);
      expect(ranSecond).toBe(true);
    });

    it('exclusao vencida e executada pelo job (ledger gravado) e a futura fica', async () => {
      const due = await mkUser();
      const later = await mkUser();
      await mig.query(
        `UPDATE users SET disabled_at = now() - interval '8 days', deletion_requested_at = now() - interval '8 days',
                deletion_scheduled_for = now() - interval '1 day', deletion_source = 'self' WHERE id = $1::uuid`,
        [due],
      );
      await mig.query(
        `UPDATE users SET disabled_at = now(), deletion_requested_at = now(),
                deletion_scheduled_for = now() + interval '5 days', deletion_source = 'admin' WHERE id = $1::uuid`,
        [later],
      );
      const executor = new AccountDeletionExecutor(
        createPostgresDeletionExecutionStore(schDb),
        KEY,
      );
      const s = new Scheduler([], createPostgresJobLock(schDb), silent);
      await s.runOnce(deletionsJob(executor, 60_000));
      expect(await n(`SELECT count(*) AS n FROM users WHERE id = $1::uuid`, [due])).toBe(0);
      expect(await n(`SELECT count(*) AS n FROM users WHERE id = $1::uuid`, [later])).toBe(1);
      expect(
        await n(
          `SELECT count(*) AS n FROM deletion_ledger WHERE hmac_key_version = $1 AND user_hmac = $2::bytea`,
          [KEY.version, deletionHmac(due, KEY)],
        ),
      ).toBe(1);
    });

    it('purga: chama bo_purge_expired_logs e devolve so contagens', async () => {
      const before = await n(
        `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'system.purge_expired_logs'`,
      );
      const counts = await createPostgresLogPurger(schDb).purgeExpiredLogs(
        `f1-26-6f-${randomUUID()}`,
      );
      expect(Object.keys(counts).sort()).toEqual([
        'admin_sessions_deleted',
        'archived_events_deleted',
        'auth_events_deleted',
        'resets_purged',
        'sync_batches_anonymized',
        'sync_batches_deleted',
      ]);
      expect(
        await n(
          `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'system.purge_expired_logs'`,
        ),
      ).toBe(before + 1);
      await new Scheduler([], createPostgresJobLock(schDb), silent).runOnce(
        purgeJob(createPostgresLogPurger(schDb), 1000),
      );
    });
  });

  describe('reset-totp', () => {
    const run = async (email: string, confirm = true) => {
      const out: string[] = [];
      let secret: Buffer = Buffer.alloc(0);
      const io: BootstrapIo = {
        readPassword: async () => '',
        readLine: async () => (confirm ? hotp(secret, totpStep(Date.now())) : '000000'),
        print: (t) => {
          out.push(t);
          const m = /chave:\s+([A-Z2-7]+)/.exec(t);
          if (m?.[1]) secret = base32Decode(m[1]);
        },
      };
      const key = randomBytes(32);
      const r = await runResetTotp(email, {
        admin: createPostgresAdminStore(boDb),
        ops: ops(),
        hasher,
        totpKey: key,
        io,
      });
      return { r, out, key, secret: () => secret };
    };

    it('troca segredo e codigos, zera anti-replay, revoga sessoes e audita sem dados do segredo', async () => {
      const id = await mkAdmin();
      const email = `f1-26-6f-adm-${id}@example.invalid`;
      await mig.query(
        `INSERT INTO admin_sessions (id, admin_id, token_hash, expires_at, absolute_expires_at)
         VALUES (gen_random_uuid(), $1::uuid, decode(md5(random()::text) || md5(random()::text), 'hex'),
                 now() + interval '1 hour', now() + interval '8 hours')`,
        [id],
      );
      const t = await run(email);
      expect(t.r).toEqual({ ok: true, sessionsRevoked: 1 });
      const row = (
        await mig.query(
          `SELECT totp_secret_enc, totp_last_step, array_length(recovery_code_hashes, 1) AS codes FROM admin_accounts WHERE id = $1::uuid`,
          [id],
        )
      ).rows[0] as { totp_secret_enc: Buffer; totp_last_step: string | null; codes: number };
      expect(openSecret(t.key, row.totp_secret_enc, id)?.equals(t.secret())).toBe(true);
      expect(row.totp_last_step).toBeNull();
      expect(row.codes).toBe(10);
      expect(
        await n(
          `SELECT count(*) AS n FROM admin_sessions WHERE admin_id = $1::uuid AND revoked_at IS NULL`,
          [id],
        ),
      ).toBe(0);
      const audit = (
        await mig.query(
          `SELECT result, details FROM admin_audit_log WHERE admin_id = $1::uuid AND action = 'admin.totp_reset'`,
          [id],
        )
      ).rows as { result: string; details: string }[];
      expect(audit).toHaveLength(1);
      expect(audit[0]?.result).toBe('ok');
      expect(JSON.parse(audit[0]?.details ?? '{}')).toEqual({
        sessions_revoked: 1,
        recovery_codes: 10,
      });
    });

    it('codigo nao confirmado, admin desativado ou nao ativado: nada muda', async () => {
      const id = await mkAdmin();
      const t = await run(`f1-26-6f-adm-${id}@example.invalid`, false);
      expect(t.r).toEqual({ ok: false, reason: 'not_confirmed' });
      const dis = await mkAdmin({ disabled: true });
      expect((await run(`f1-26-6f-adm-${dis}@example.invalid`)).r).toEqual({
        ok: false,
        reason: 'not_active',
      });
      expect((await run('f1-26-6f-adm-nao-existe@example.invalid')).r).toEqual({
        ok: false,
        reason: 'not_found',
      });
      const enc = (
        await mig.query(`SELECT totp_secret_enc FROM admin_accounts WHERE id = $1::uuid`, [id])
      ).rows[0] as { totp_secret_enc: Buffer };
      expect(enc.totp_secret_enc.toString()).toBe('segredo-antigo');
    });

    it('funcao recusa admin inexistente e argumentos invalidos com auditoria denied', async () => {
      const ghost = randomUUID();
      const r = await opsDb.withTransaction((c) =>
        c.query(
          `SELECT cifrai.bo_admin_reset_totp($1::uuid, $2::bytea, $3::text[], 'f1-26-6f-ghost') AS r`,
          [ghost, Buffer.from('x'), ['h']],
        ),
      );
      expect((r.rows[0] as { r: { ok: boolean; code: string } }).r).toEqual({
        ok: false,
        code: 'ADMIN_NOT_FOUND',
      });
      const id = await mkAdmin();
      const bad = await opsDb.withTransaction((c) =>
        c.query(
          `SELECT cifrai.bo_admin_reset_totp($1::uuid, NULL, '{}'::text[], 'f1-26-6f-bad') AS r`,
          [id],
        ),
      );
      expect((bad.rows[0] as { r: { code: string } }).r.code).toBe('INVALID_ARGUMENT');
      expect(
        await n(
          `SELECT count(*) AS n FROM admin_audit_log WHERE request_id IN ('f1-26-6f-ghost', 'f1-26-6f-bad') AND result = 'denied'`,
        ),
      ).toBe(2);
    });
  });

  describe('verify-audit', () => {
    it('cadeia integra: ok com contagem, e a verificacao se audita', async () => {
      const out: string[] = [];
      expect(await runVerifyAudit(ops(), { print: (t) => out.push(t) })).toBe(0);
      expect(out.join('')).toMatch(/integra \(\d+ linhas/);
      expect(
        await n(`SELECT count(*) AS n FROM admin_audit_log WHERE action = 'system.audit_verify'`),
      ).toBeGreaterThan(0);
    });

    // Adultera dentro de uma transacao do dono (desliga o gatilho de imutabilidade) e SEMPRE desfaz.
    const tampered = async (mutate: (seq: number) => Promise<void>) => {
      await mig.query('BEGIN');
      try {
        await mig.query(`ALTER TABLE admin_audit_log DISABLE TRIGGER USER`);
        const seq = Number(
          (
            await mig.query(
              `SELECT chain_seq FROM admin_audit_log ORDER BY chain_seq DESC OFFSET 3 LIMIT 1`,
            )
          ).rows[0]?.chain_seq,
        );
        await mutate(seq);
        // religa antes de verificar: a verificacao grava a propria linha de auditoria (gatilho da cadeia)
        await mig.query(`ALTER TABLE admin_audit_log ENABLE TRIGGER USER`);
        const r = (await mig.query(`SELECT cifrai.bo_audit_verify('f1-26-6f-tamper') AS r`))
          .rows[0] as { r: { ok: boolean; first_break_seq: number; reason: string } };
        return { seq, ...r.r };
      } finally {
        await mig.query('ROLLBACK');
      }
    };

    it('linha alterada: aponta a primeira quebra (ROW_HASH_MISMATCH)', async () => {
      const t = await tampered(async (seq) => {
        await mig.query(
          `UPDATE admin_audit_log SET action = 'admin.forjada' WHERE chain_seq = $1`,
          [seq],
        );
      });
      expect(t.ok).toBe(false);
      expect(t.first_break_seq).toBe(t.seq);
      expect(t.reason).toBe('ROW_HASH_MISMATCH');
    });

    it('linha removida: SEQ_GAP na seguinte; prev_hash trocado: PREV_HASH_MISMATCH', async () => {
      const gap = await tampered(async (seq) => {
        await mig.query(`DELETE FROM admin_audit_log WHERE chain_seq = $1`, [seq]);
      });
      expect(gap).toMatchObject({ ok: false, first_break_seq: gap.seq + 1, reason: 'SEQ_GAP' });
      const prev = await tampered(async (seq) => {
        await mig.query(
          `UPDATE admin_audit_log SET prev_hash = decode(repeat('ab', 32), 'hex') WHERE chain_seq = $1`,
          [seq],
        );
      });
      expect(prev).toMatchObject({
        ok: false,
        first_break_seq: prev.seq,
        reason: 'PREV_HASH_MISMATCH',
      });
    });

    it('apos o rollback a cadeia segue integra', async () => {
      expect(await runVerifyAudit(ops(), { print: () => {} })).toBe(0);
    });
  });

  describe('reapply-deletions', () => {
    it('reaplica so a conta cujo HMAC esta no ledger (restore de backup) e preserva as demais', async () => {
      const ghost = await mkUser();
      const keep = await mkUser();
      await mig.query(
        `UPDATE users SET disabled_at = now() - interval '8 days', deletion_requested_at = now() - interval '8 days',
                deletion_scheduled_for = now() - interval '1 day', deletion_source = 'admin' WHERE id = $1::uuid`,
        [ghost],
      );
      const executor = new AccountDeletionExecutor(
        createPostgresDeletionExecutionStore(schDb),
        KEY,
      );
      expect((await executor.runDue()).executed).toBeGreaterThanOrEqual(1);
      expect(await n(`SELECT count(*) AS n FROM users WHERE id = $1::uuid`, [ghost])).toBe(0);
      // "restore": a conta volta com o mesmo id, ativa, e com dados.
      await mkUser(ghost);
      await mig.query(
        `INSERT INTO user_auth_events (user_id, event_type) VALUES ($1::uuid, 'deletion_requested')`,
        [ghost],
      );

      const s = await reapplyDeletions(ops(), [KEY]);
      expect(s.reapplied).toBe(1);
      expect(s.failed).toBe(0);
      expect(await n(`SELECT count(*) AS n FROM users WHERE id = $1::uuid`, [ghost])).toBe(0);
      expect(
        await n(`SELECT count(*) AS n FROM user_auth_events WHERE user_id = $1::uuid`, [ghost]),
      ).toBe(0);
      expect(await n(`SELECT count(*) AS n FROM users WHERE id = $1::uuid`, [keep])).toBe(1);
      expect(
        await n(
          `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'system.reapply_deletion' AND target_user_id = $1::uuid AND result = 'ok'`,
          [ghost],
        ),
      ).toBe(1);
      // idempotente: segunda rodada nao encontra nada
      expect((await reapplyDeletions(ops(), [KEY])).reapplied).toBe(0);
    });

    it('chave errada na versao ja registrada: key_mismatch auditado e ninguem e apagado; versao desconhecida nao apaga', async () => {
      const id = await mkUser();
      const other = { secret: randomBytes(32), version: KEY.version };
      const s = await reapplyDeletions(ops(), [other, { ...KEY, version: 62 }]);
      expect(s.reapplied).toBe(0);
      const r = await ops().reapplyDeletion(id, other.secret, other.version, 'f1-26-6f-km');
      expect(r).toEqual({ ok: false, code: 'key_mismatch' });
      expect(await n(`SELECT count(*) AS n FROM users WHERE id = $1::uuid`, [id])).toBe(1);
      expect(
        await n(
          `SELECT count(*) AS n FROM admin_audit_log WHERE request_id = 'f1-26-6f-km' AND result = 'denied'`,
        ),
      ).toBe(1);
    });

    it('chave certa com HMAC fora do ledger: NOT_IN_LEDGER (auditado) e a conta fica', async () => {
      const id = await mkUser();
      const r = await ops().reapplyDeletion(id, KEY.secret, KEY.version, 'f1-26-6f-x');
      expect(r).toEqual({ ok: false, code: 'NOT_IN_LEDGER' });
      expect(await n(`SELECT count(*) AS n FROM users WHERE id = $1::uuid`, [id])).toBe(1);
      expect(
        await n(
          `SELECT count(*) AS n FROM admin_audit_log WHERE request_id = 'f1-26-6f-x' AND result = 'denied'`,
        ),
      ).toBe(1);
    });

    it('lote de HMACs acima de 1000 e recusado (CA302) e HMAC curto e invalido (CA301)', async () => {
      const big = Array.from({ length: 1001 }, () => randomBytes(32));
      await expect(ops().ledgerMatch(KEY.version, big)).rejects.toMatchObject({ code: 'CA302' });
      await expect(
        ops().reapplyDeletion(randomUUID(), Buffer.alloc(5), KEY.version, 'f1-26-6f-short'),
      ).rejects.toMatchObject({ code: 'CA301' });
    });
  });

  describe('privilegios do scheduler (N1)', () => {
    it('lista os vencidos por funcao, sem ler tabela/view, e recusa fora do limite', async () => {
      const store = createPostgresDeletionExecutionStore(schDb);
      expect(Array.isArray(await store.listDue(5))).toBe(true);
      await expect(store.listDue(0)).rejects.toMatchObject({ code: 'CA301' });
      await expect(store.listDue(501)).rejects.toMatchObject({ code: 'CA301' });
      for (const sql of [
        `SELECT id FROM cifrai.users LIMIT 1`,
        `SELECT id FROM cifrai.admin_v_users LIMIT 1`,
        `SELECT user_hmac FROM cifrai.deletion_ledger`,
        `SELECT cifrai.bo_login_lookup('x@example.invalid')`,
        `SELECT cifrai.bo_reapply_deletion(gen_random_uuid(), repeat('a', 32)::bytea, 1::smallint, 'x')`,
      ]) {
        await expect(schDb.withConnection((c) => c.query(sql))).rejects.toMatchObject({
          code: '42501',
        });
      }
    });
    it('chave curta ou versao invalida = CA301 (o banco calcula o HMAC)', async () => {
      const store = createPostgresDeletionExecutionStore(schDb);
      await expect(
        store.execute(randomUUID(), 1, Buffer.alloc(8), 'f1-26-9-short'),
      ).rejects.toMatchObject({ code: 'CA301' });
      await expect(
        store.execute(randomUUID(), 0, Buffer.alloc(32, 1), 'f1-26-9-ver'),
      ).rejects.toMatchObject({ code: 'CA301' });
    });
  });

  describe('privilegios', () => {
    it('cifrai_app nao executa as funcoes novas; cifrai_backoffice nao le o ledger nem a auditoria', async () => {
      for (const sql of [
        `SELECT cifrai.bo_audit_verify('x')`,
        `SELECT cifrai.bo_admin_reset_totp(gen_random_uuid(), 'x'::bytea, '{a}', 'x')`,
        `SELECT * FROM cifrai.bo_deletion_ledger_match(1::smallint, '{}'::bytea[])`,
        `SELECT cifrai.bo_reapply_deletion(gen_random_uuid(), repeat('a', 32)::bytea, 1::smallint, 'x')`,
      ]) {
        await expect(appDb.withConnection((c) => c.query(sql))).rejects.toMatchObject({
          code: '42501',
        });
      }
      for (const sql of [
        `SELECT cifrai.bo_account_create('f1-26-9-x@example.invalid', 'h', 'x')`,
        `SELECT cifrai.bo_account_activate(gen_random_uuid(), 'x'::bytea, '{a}', 'x')`,
        `SELECT cifrai.bo_admin_reset_totp(gen_random_uuid(), 'x'::bytea, '{a}', 'x')`,
        `SELECT * FROM cifrai.bo_deletion_ledger_match(1::smallint, '{}'::bytea[])`,
        `SELECT cifrai.bo_reapply_deletion(gen_random_uuid(), repeat('a', 32)::bytea, 1::smallint, 'x')`,
        `SELECT cifrai.bo_audit_verify('x')`,
        // N1/N2: o back-office tambem nao executa nem lista as exclusoes nem purga logs (so o scheduler)
        `SELECT cifrai.bo_execute_deletion(gen_random_uuid(), 1::smallint, repeat('a', 32)::bytea, 'x')`,
        `SELECT cifrai.bo_list_due_deletions(10)`,
        `SELECT cifrai.bo_purge_expired_logs('x')`,
      ]) {
        // A2: o papel do HTTP/agendador nao executa as 6 funcoes so-CLI
        await expect(boDb.withConnection((c) => c.query(sql))).rejects.toMatchObject({
          code: '42501',
        });
      }
      for (const sql of [
        `SELECT user_hmac FROM cifrai.deletion_ledger`,
        `SELECT row_hash FROM cifrai.admin_audit_log`,
      ]) {
        await expect(boDb.withConnection((c) => c.query(sql))).rejects.toMatchObject({
          code: '42501',
        });
      }
    });
  });
});
