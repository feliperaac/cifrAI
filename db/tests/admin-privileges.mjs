// F1-26.1 (ADR-0007): privilegios das tabelas/views administrativas para cifrai_app, cifrai_backoffice e cifrai_mig,
// e imutabilidade/hash encadeado de admin_audit_log. Tudo em transacao com ROLLBACK (nao deixa dados).
// Env: PGHOST, PGPORT, PGDATABASE; senhas: PGPASSWORD (cifrai_app), PG_MIG_PASSWORD, PG_BACKOFFICE_PASSWORD.
import { createRequire } from 'node:module';

const pg = await import('pg')
  .then((m) => m.default)
  .catch(() => createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg'));

let failed = false;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name} ${detail}`);
  if (!ok) failed = true;
};
const connect = async (user, password) => {
  const c = new pg.Client({
    host: process.env.PGHOST ?? '127.0.0.1',
    port: Number(process.env.PGPORT ?? 5432),
    user,
    password,
    database: process.env.PGDATABASE ?? 'cifrai',
  });
  await c.connect();
  return c;
};
const expectErr = async (client, name, sql, params, code) => {
  await client.query('SAVEPOINT sp');
  try {
    await client.query(sql, params);
    check(name, false, 'executou sem erro');
  } catch (e) {
    check(name, e.code === code, `code=${e.code} ${e.message}`);
  }
  await client.query('ROLLBACK TO SAVEPOINT sp');
};

const ADMIN_TABLES = [
  'admin_accounts',
  'admin_sessions',
  'admin_audit_log',
  'progress_resets',
  'progress_events_archive',
  'deletion_ledger',
];
const LOG_TABLES = ['user_auth_events', 'sync_batches'];
const VIEWS = [
  'admin_v_users',
  'admin_v_user_sessions',
  'admin_v_auth_events',
  'admin_v_sync_batches',
  'admin_v_progress_resets',
  'admin_v_metrics_daily',
];
const SENSITIVE = ['password_hash', 'google_sub', 'token_hash', 'birth_date'];

// ---- cifrai_app
const app = await connect('cifrai_app', process.env.PGPASSWORD);
await app.query('BEGIN');
for (const t of ADMIN_TABLES) {
  for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
    const ok = (
      await app.query('SELECT has_table_privilege($1, $2, $3) AS p', [
        'cifrai_app',
        `cifrai.${t}`,
        op,
      ])
    ).rows[0].p;
    check(`app sem ${op} em ${t}`, !ok);
  }
}
for (const t of LOG_TABLES) {
  const priv = async (op) =>
    (
      await app.query('SELECT has_table_privilege($1, $2, $3) AS p', [
        'cifrai_app',
        `cifrai.${t}`,
        op,
      ])
    ).rows[0].p;
  check(
    `app so INSERT em ${t}`,
    (await priv('INSERT')) &&
      !(await priv('SELECT')) &&
      !(await priv('UPDATE')) &&
      !(await priv('DELETE')) &&
      !(await priv('TRUNCATE')),
  );
}
for (const v of VIEWS) {
  const ok = (
    await app.query('SELECT has_table_privilege($1, $2, $3) AS p', [
      'cifrai_app',
      `cifrai.${v}`,
      'SELECT',
    ])
  ).rows[0].p;
  check(`app sem SELECT na view ${v}`, !ok);
}
await expectErr(
  app,
  'app: SELECT admin_audit_log negado',
  'SELECT id FROM admin_audit_log LIMIT 1',
  [],
  '42501',
);
await expectErr(
  app,
  'app: INSERT admin_audit_log negado',
  "INSERT INTO admin_audit_log (action, result) VALUES ('x', 'ok')",
  [],
  '42501',
);
await expectErr(
  app,
  'app: SELECT admin_accounts negado',
  'SELECT id FROM admin_accounts LIMIT 1',
  [],
  '42501',
);
await expectErr(
  app,
  'app: SELECT progress_events_archive negado',
  'SELECT id FROM progress_events_archive LIMIT 1',
  [],
  '42501',
);
await expectErr(
  app,
  'app: SELECT user_auth_events negado',
  'SELECT id FROM user_auth_events LIMIT 1',
  [],
  '42501',
);
await expectErr(
  app,
  'app: UPDATE sync_batches negado',
  'UPDATE sync_batches SET accepted = 1',
  [],
  '42501',
);
await expectErr(
  app,
  'app: DELETE user_auth_events negado',
  'DELETE FROM user_auth_events',
  [],
  '42501',
);
await app.query(
  "INSERT INTO user_auth_events (user_id, event_type, reason, ip, user_agent, client_kind) VALUES (NULL, 'login_failed', 'unknown_email', '203.0.113.9', 'ua', 'web')",
);
check('app INSERT user_auth_events (user_id NULL, sem e-mail)', true);
await app.query(
  "INSERT INTO sync_batches (device_id, accepted, duplicate, rejected, reject_codes) VALUES (gen_random_uuid(), 1, 0, 0, '{}')",
);
check('app INSERT sync_batches', true);
// V017: colunas de duracao/epoca e motivo pending_deletion
await app.query(
  "INSERT INTO sync_batches (device_id, accepted, duplicate, rejected, reject_codes, duration_ms, progress_epoch) VALUES (gen_random_uuid(), 1, 0, 0, '{}', 12, 0)",
);
check('V017 app INSERT sync_batches com duration_ms/progress_epoch', true);
await expectErr(
  app,
  'V017 CHECK duration_ms negativo',
  "INSERT INTO sync_batches (device_id, accepted, duplicate, rejected, reject_codes, duration_ms) VALUES (gen_random_uuid(), 0, 0, 0, '{}', -1)",
  [],
  '23514',
);
await expectErr(
  app,
  'V017 CHECK progress_epoch negativo',
  "INSERT INTO sync_batches (device_id, accepted, duplicate, rejected, reject_codes, progress_epoch) VALUES (gen_random_uuid(), 0, 0, 0, '{}', -1)",
  [],
  '23514',
);
await app.query(
  "INSERT INTO user_auth_events (event_type, reason) VALUES ('login_failed', 'pending_deletion')",
);
check('V017 reason pending_deletion aceito', true);
await expectErr(
  app,
  'V017 reason invalido recusado',
  "INSERT INTO user_auth_events (event_type, reason) VALUES ('login_failed', 'outro')",
  [],
  '23514',
);
for (const [col] of [['duration_ms'], ['progress_epoch']]) {
  const sel = (
    await app.query('SELECT has_column_privilege($1, $2, $3, $4) AS p', [
      'cifrai_app',
      'cifrai.sync_batches',
      col,
      'SELECT',
    ])
  ).rows[0].p;
  check(`V017 app sem SELECT em sync_batches.${col}`, !sel);
}
await expectErr(
  app,
  'CHECK tipo de evento de auth',
  "INSERT INTO user_auth_events (event_type) VALUES ('hack')",
  [],
  '23514',
);
await app.query('UPDATE users SET disabled_at = now() WHERE false');
check('app UPDATE users.disabled_at ok (privilegio de tabela)', true);
await app.query('ROLLBACK');
await app.end();

// ---- cifrai_backoffice
const bo = await connect('cifrai_backoffice', process.env.PG_BACKOFFICE_PASSWORD);
const who = (
  await bo.query(
    "SELECT session_user AS u, current_schema() AS s, current_setting('timezone') AS tz, rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = session_user",
  )
).rows[0];
check(
  'conectado como cifrai_backoffice, sem superuser/createrole/createdb, UTC, schema cifrai',
  who.u === 'cifrai_backoffice' &&
    !who.rolsuper &&
    !who.rolcreaterole &&
    !who.rolcreatedb &&
    who.tz === 'UTC' &&
    who.s === 'cifrai',
  JSON.stringify(who),
);
await bo.query('BEGIN');
for (const v of VIEWS) {
  await bo.query(`SELECT count(*) FROM cifrai.${v}`);
  check(`backoffice le a view ${v}`, true);
}
await bo.query('SELECT duration_ms, progress_epoch FROM cifrai.admin_v_sync_batches LIMIT 1');
check('V017 backoffice le duration_ms/progress_epoch pela view', true);
for (const t of [
  'users',
  'sessions',
  'user_progress_state',
  ...ADMIN_TABLES,
  ...LOG_TABLES,
  'progress_events',
  'flyway_schema_history',
]) {
  for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
    const ok = (await bo.query('SELECT has_table_privilege($1, $2) AS p', [`cifrai.${t}`, op]))
      .rows[0].p;
    check(`backoffice sem ${op} na tabela ${t}`, !ok);
  }
}
for (const v of VIEWS) {
  for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
    const ok = (await bo.query('SELECT has_table_privilege($1, $2) AS p', [`cifrai.${v}`, op]))
      .rows[0].p;
    check(`backoffice sem ${op} na view ${v}`, !ok);
  }
}
await expectErr(bo, 'backoffice: SELECT users negado', 'SELECT id FROM users LIMIT 1', [], '42501');
await expectErr(
  bo,
  'backoffice: SELECT admin_audit_log negado',
  'SELECT id FROM admin_audit_log LIMIT 1',
  [],
  '42501',
);
await expectErr(
  bo,
  'backoffice: INSERT admin_audit_log negado',
  "INSERT INTO admin_audit_log (action, result) VALUES ('x', 'ok')",
  [],
  '42501',
);
await expectErr(
  bo,
  'backoffice: UPDATE admin_audit_log negado',
  "UPDATE admin_audit_log SET action = 'x'",
  [],
  '42501',
);
await expectErr(
  bo,
  'backoffice: DELETE admin_audit_log negado',
  'DELETE FROM admin_audit_log',
  [],
  '42501',
);
await expectErr(
  bo,
  'backoffice: TRUNCATE admin_audit_log negado',
  'TRUNCATE admin_audit_log',
  [],
  '42501',
);
await expectErr(
  bo,
  'backoffice: UPDATE via view impossivel (view nao atualizavel)',
  'UPDATE admin_v_users SET email = email',
  [],
  '55000',
);
await expectErr(bo, 'backoffice: DDL negado', 'CREATE TABLE cifrai.bo_hack (x int)', [], '42501');
await expectErr(bo, 'backoffice: lo_create negado', 'SELECT lo_create(0)', [], '42501');
await expectErr(
  bo,
  'backoffice: executar admin_audit_hash negado',
  'SELECT admin_audit_hash(NULL::admin_audit_log)',
  [],
  '42501',
);
const cols = (
  await bo.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'cifrai' AND table_name = ANY($1::text[]) AND column_name = ANY($2::text[])`,
    [VIEWS, SENSITIVE],
  )
).rows;
check(
  'views sem password_hash/google_sub/token_hash/birth_date',
  cols.length === 0,
  JSON.stringify(cols),
);
const viewCols = (
  await bo.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'cifrai' AND table_name = 'admin_v_users' ORDER BY ordinal_position",
  )
).rows.map((r) => r.column_name);
check(
  'admin_v_users expoe faixa etaria e flags de login',
  ['age_band', 'has_password', 'has_google'].every((c) => viewCols.includes(c)),
  viewCols.join(','),
);
await bo.query('ROLLBACK');
await bo.end();

const mig0 = await connect('cifrai_mig', process.env.PG_MIG_PASSWORD);
// ---- cifrai_backoffice_ops (V021, A2): papel so-CLI. Senha opcional (PG_BACKOFFICE_OPS_PASSWORD); sem ela so os catalogos.
{
  const OPS_PW = process.env.PG_BACKOFFICE_OPS_PASSWORD;
  const meta = await mig0.query(
    `SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = 'cifrai_backoffice_ops'`,
  );
  check('papel cifrai_backoffice_ops existe', meta.rows.length === 1);
  const r = meta.rows[0] ?? {};
  check(
    'ops: LOGIN, sem superuser/createrole/createdb/replication/bypassrls',
    r.rolcanlogin &&
      !r.rolsuper &&
      !r.rolcreaterole &&
      !r.rolcreatedb &&
      !r.rolreplication &&
      !r.rolbypassrls,
    JSON.stringify(r),
  );
  const tp = async (t, op) =>
    (
      await mig0.query('SELECT has_table_privilege($1, $2, $3) AS p', [
        'cifrai_backoffice_ops',
        `cifrai.${t}`,
        op,
      ])
    ).rows[0].p;
  for (const t of [...ADMIN_TABLES, ...LOG_TABLES, 'users', ...VIEWS]) {
    for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
      check(`ops sem ${op} em ${t}`, !(await tp(t, op)));
    }
  }
  const fp = async (role, sig) =>
    (await mig0.query('SELECT has_function_privilege($1, $2, $3) AS p', [role, sig, 'EXECUTE']))
      .rows[0].p;
  const OPS_SIGS = [
    'cifrai.bo_account_create(text,text,text)',
    'cifrai.bo_account_activate(uuid,bytea,text[],text)',
    'cifrai.bo_admin_reset_totp(uuid,bytea,text[],text)',
    'cifrai.bo_deletion_ledger_match(smallint,bytea[])',
    'cifrai.bo_reapply_deletion(uuid,bytea,smallint,text)',
    'cifrai.bo_audit_verify(text)',
  ];
  for (const sig of OPS_SIGS) {
    check(
      `EXECUTE ${sig}: ops sim, backoffice/app/public nao`,
      (await fp('cifrai_backoffice_ops', sig)) &&
        !(await fp('cifrai_backoffice', sig)) &&
        !(await fp('cifrai_app', sig)) &&
        !(await fp('public', sig)),
    );
  }
  const total = (
    await mig0.query(
      `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'cifrai' AND has_function_privilege('cifrai_backoffice_ops', p.oid, 'EXECUTE')
          AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = 'cifrai_mig') AND p.proname LIKE 'bo\\_%'`,
    )
  ).rows[0].n;
  check('ops executa exatamente 6 funcoes bo_*', total === 6, `n=${total}`);
  const ddl = await mig0.query(
    `SELECT has_schema_privilege('cifrai_backoffice_ops', 'cifrai', 'CREATE') AS c, has_database_privilege('cifrai_backoffice_ops', current_database(), 'CREATE') AS d`,
  );
  check(
    'ops sem CREATE no schema cifrai nem no banco',
    !ddl.rows[0].c && !ddl.rows[0].d,
    JSON.stringify(ddl.rows[0]),
  );
  if (OPS_PW) {
    const ops = await connect('cifrai_backoffice_ops', OPS_PW);
    await ops.query('BEGIN');
    await expectErr(ops, 'ops: DDL negado', 'CREATE TABLE cifrai.ops_hack (x int)', [], '42501');
    await expectErr(ops, 'ops: lo_create negado', 'SELECT lo_create(0)', [], '42501');
    await expectErr(ops, 'ops: SELECT users negado', 'SELECT id FROM users LIMIT 1', [], '42501');
    await ops.query('ROLLBACK');
    await ops.end();
  } else {
    console.log('AVISO: PG_BACKOFFICE_OPS_PASSWORD ausente; ops so verificado pelos catalogos');
  }
}

// ---- cifrai_scheduler (V022, N1): agendador in-process, so EXECUTE em 3 funcoes. Senha opcional (PG_SCHEDULER_PASSWORD).
{
  const SCHED_PW = process.env.PG_SCHEDULER_PASSWORD;
  const meta = await mig0.query(
    `SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = 'cifrai_scheduler'`,
  );
  check('papel cifrai_scheduler existe', meta.rows.length === 1);
  const r = meta.rows[0] ?? {};
  check(
    'scheduler: LOGIN, sem superuser/createrole/createdb/replication/bypassrls',
    r.rolcanlogin &&
      !r.rolsuper &&
      !r.rolcreaterole &&
      !r.rolcreatedb &&
      !r.rolreplication &&
      !r.rolbypassrls,
    JSON.stringify(r),
  );
  const tp = async (t, op) =>
    (
      await mig0.query('SELECT has_table_privilege($1, $2, $3) AS p', [
        'cifrai_scheduler',
        `cifrai.${t}`,
        op,
      ])
    ).rows[0].p;
  for (const t of [...ADMIN_TABLES, ...LOG_TABLES, 'users', ...VIEWS]) {
    for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
      check(`scheduler sem ${op} em ${t}`, !(await tp(t, op)));
    }
  }
  const fp = async (role, sig) =>
    (await mig0.query('SELECT has_function_privilege($1, $2, $3) AS p', [role, sig, 'EXECUTE']))
      .rows[0].p;
  for (const sig of [
    'cifrai.bo_list_due_deletions(integer)',
    'cifrai.bo_execute_deletion(uuid,smallint,bytea,text)',
    'cifrai.bo_purge_expired_logs(text)',
  ]) {
    check(
      `EXECUTE ${sig}: scheduler sim; backoffice/ops/app/public nao`,
      (await fp('cifrai_scheduler', sig)) &&
        !(await fp('cifrai_backoffice', sig)) &&
        !(await fp('cifrai_backoffice_ops', sig)) &&
        !(await fp('cifrai_app', sig)) &&
        !(await fp('public', sig)),
    );
  }
  const total = (
    await mig0.query(
      `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'cifrai' AND has_function_privilege('cifrai_scheduler', p.oid, 'EXECUTE')
          AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = 'cifrai_mig')`,
    )
  ).rows[0].n;
  check('scheduler executa exatamente 3 funcoes do schema', total === 3, `n=${total}`);
  const ddl = await mig0.query(
    `SELECT has_schema_privilege('cifrai_scheduler', 'cifrai', 'CREATE') AS c, has_database_privilege('cifrai_scheduler', current_database(), 'CREATE') AS d`,
  );
  check(
    'scheduler sem CREATE no schema nem no banco',
    !ddl.rows[0].c && !ddl.rows[0].d,
    JSON.stringify(ddl.rows[0]),
  );
  if (SCHED_PW) {
    const sc = await connect('cifrai_scheduler', SCHED_PW);
    await sc.query('BEGIN');
    await expectErr(
      sc,
      'scheduler: DDL negado',
      'CREATE TABLE cifrai.sched_hack (x int)',
      [],
      '42501',
    );
    await expectErr(
      sc,
      'scheduler: SELECT users negado',
      'SELECT id FROM users LIMIT 1',
      [],
      '42501',
    );
    await sc.query('ROLLBACK');
    await sc.end();
  } else {
    console.log('AVISO: PG_SCHEDULER_PASSWORD ausente; scheduler so verificado pelos catalogos');
  }
}

// ---- cifrai_mig: nem o dono altera a auditoria; hash encadeado
const mig = await connect('cifrai_mig', process.env.PG_MIG_PASSWORD);
await mig.query('BEGIN');
const ins = async (action, extra = {}) =>
  (
    await mig.query(
      `INSERT INTO admin_audit_log (action, result, reason, target_user_id, ip, user_agent, details, prev_hash, row_hash)
       VALUES ($1, 'ok', $2, $3, $4, 'ua', $5, '\\x00'::bytea || decode(repeat('11', 31), 'hex'), decode(repeat('22', 32), 'hex'))
       RETURNING id, chain_seq, prev_hash, row_hash`,
      [action, extra.reason ?? null, extra.target ?? null, extra.ip ?? null, extra.details ?? '{}'],
    )
  ).rows[0];
const a = await ins('test.first', { reason: 'chamado 1', ip: '203.0.113.1', details: '{"n":1}' });
const b = await ins('test.second', { target: '00000000-0000-0000-0000-000000000001' });
const zeros = Buffer.alloc(32);
check(
  'hash: 1a linha (se tabela vazia) ou continua cadeia; chain_seq cresce de 1 em 1',
  Number(b.chain_seq) === Number(a.chain_seq) + 1,
  `${a.chain_seq} -> ${b.chain_seq}`,
);
check(
  'hash: prev_hash da 2a = row_hash da 1a (gatilho ignora valores do inserter)',
  Buffer.compare(b.prev_hash, a.row_hash) === 0,
);
check(
  'hash: prev_hash informado pelo inserter foi sobrescrito',
  Buffer.compare(a.prev_hash, Buffer.concat([Buffer.from([0]), Buffer.alloc(31, 0x11)])) !== 0,
);
if (Number(a.chain_seq) === 1)
  check('hash: genesis = 32 bytes zero', Buffer.compare(a.prev_hash, zeros) === 0);
const recomputed = (
  await mig.query(
    'SELECT admin_audit_hash(l) = l.row_hash AS ok FROM admin_audit_log l WHERE l.id = ANY($1::bigint[]) ORDER BY l.id',
    [[a.id, b.id]],
  )
).rows;
check(
  'hash: admin_audit_hash recalcula o row_hash das duas linhas',
  recomputed.length === 2 && recomputed.every((r) => r.ok),
);
await expectErr(
  mig,
  'mig: UPDATE admin_audit_log barrado pelo gatilho',
  "UPDATE admin_audit_log SET action = 'x'",
  [],
  'CA001',
);
await expectErr(
  mig,
  'mig: DELETE admin_audit_log barrado pelo gatilho',
  'DELETE FROM admin_audit_log',
  [],
  'CA001',
);
await expectErr(
  mig,
  'mig: TRUNCATE admin_audit_log barrado pelo gatilho',
  'TRUNCATE admin_audit_log',
  [],
  'CA001',
);
await expectErr(
  mig,
  'mig: details nao-objeto-JSON barrado pelo CHECK',
  "INSERT INTO admin_audit_log (action, result, details, prev_hash, row_hash) VALUES ('x','ok','[]', decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex'))",
  [],
  '23514',
);
const fns = (
  await mig.query(
    `SELECT p.proname, p.prosecdef, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'cifrai' AND p.prosecdef`,
  )
).rows;
check(
  'toda funcao SECURITY DEFINER fixa o search_path',
  fns.every((f) => (f.proconfig ?? []).some((c) => c.startsWith('search_path='))),
  JSON.stringify(fns),
);
const noPin = (
  await mig.query(
    `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'cifrai' AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')`,
  )
).rows;
check('toda funcao do schema cifrai fixa search_path', noPin.length === 0, JSON.stringify(noPin));
await mig.query('ROLLBACK');
const left = (
  await mig.query('SELECT count(*)::int AS n FROM admin_audit_log WHERE action LIKE $1', ['test.%'])
).rows[0].n;
check('rollback nao deixou linhas de teste na auditoria', left === 0, `n=${left}`);
await mig.end();
await mig0.end();
process.exit(failed ? 1 : 0);
