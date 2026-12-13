// F1-26.2 (ADR-0007): funcoes SECURITY DEFINER (bo_* do back-office, sync_* do app, int_* internas) e a trilha de auditoria.
// ATENCAO: so rodar em Postgres EFEMERO (pnpm validate --db). Os papeis reais exigem dados COMMITADOS (cada papel tem a sua
// conexao) e a auditoria e imutavel: as linhas de teste ficam na admin_audit_log. Usuarios/admins de teste sao removidos no fim.
// Env: PGHOST, PGPORT, PGDATABASE; senhas: PGPASSWORD (cifrai_app), PG_MIG_PASSWORD, PG_BACKOFFICE_PASSWORD.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

const pg = await import('pg')
  .then((m) => m.default)
  .catch(() => createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg'));

let failed = false;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name} ${ok ? '' : detail}`);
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
const errOf = async (client, sql, params = []) => {
  try {
    await client.query(sql, params);
    return null;
  } catch (e) {
    return e;
  }
};
const expectErr = async (client, name, sql, params, code) => {
  const e = await errOf(client, sql, params);
  check(name, e?.code === code, e ? `code=${e.code} ${e.message}` : 'executou sem erro');
};
const one = async (c, sql, params = []) => (await c.query(sql, params)).rows[0];
const num = async (c, sql, params = []) => Number((await one(c, sql, params)).n);

const mig = await connect('cifrai_mig', process.env.PG_MIG_PASSWORD);
const bo = await connect('cifrai_backoffice', process.env.PG_BACKOFFICE_PASSWORD);
const app = await connect('cifrai_app', process.env.PGPASSWORD);
// V021 (A2): funcoes so-CLI sao do cifrai_backoffice_ops (senha so no shell/ambiente de teste). Sem ela o teste nao roda:
// chamar como cifrai_mig nao reproduz o papel (o gatilho de auditoria depende do chamador).
const OPS_PW = process.env.PG_BACKOFFICE_OPS_PASSWORD;
if (!OPS_PW) {
  console.log('FAIL defina PG_BACKOFFICE_OPS_PASSWORD (papel cifrai_backoffice_ops, V021)');
  process.exit(1);
}
const ops = await connect('cifrai_backoffice_ops', OPS_PW);
// V022 (N1): agendador in-process tem papel proprio; bo_execute_deletion, bo_purge_expired_logs e bo_list_due_deletions so dele.
const SCHED_PW = process.env.PG_SCHEDULER_PASSWORD;
if (!SCHED_PW) {
  console.log('FAIL defina PG_SCHEDULER_PASSWORD (papel cifrai_scheduler, V022)');
  process.exit(1);
}
const sched = await connect('cifrai_scheduler', SCHED_PW);
const SCHED_FNS = ['bo_execute_deletion', 'bo_purge_expired_logs', 'bo_list_due_deletions'];
const OPS_FNS = [
  'bo_account_create',
  'bo_account_activate',
  'bo_admin_reset_totp',
  'bo_deletion_ledger_match',
  'bo_reapply_deletion',
  'bo_audit_verify',
];

const TAG = `f1-26-2-${randomUUID().slice(0, 8)}`;
const email = (n) => `${TAG}-${n}@example.invalid`;
const IP = '203.0.113.7';
const UA = 'test-agent';
let reqN = 0;
const req = () => `${TAG}-r${++reqN}`;
const REASON = 'chamado 4711: pedido do titular';
const nowStep = () => Math.floor(Date.now() / 30000);

// ---- fabricas (como cifrai_mig: dono, committed)
const mkUser = async (n, opts = {}) =>
  (
    await one(
      mig,
      `INSERT INTO users (email, password_hash, display_name) VALUES ($1, 'argon2-fake', $2) RETURNING id`,
      [email(n), opts.name ?? `Teste ${n}`],
    )
  ).id;
const mkSession = async (userId) =>
  one(
    mig,
    `INSERT INTO sessions (id, user_id, token_hash, expires_at, absolute_expires_at)
     VALUES (gen_random_uuid(), $1, decode(md5(random()::text) || md5(random()::text), 'hex'), now() + interval '1 day', now() + interval '7 days')
     RETURNING id`,
    [userId],
  );
const mkEvent = async (userId, i, effectiveDaysAgo = 1) =>
  await one(
    mig,
    `INSERT INTO progress_events (id, user_id, device_id, client_seq, event_type, schema_version, content_version, payload,
                                    payload_hash, client_ts, effective_ts, client_tz, local_date)
       VALUES (gen_random_uuid(), $1, '11111111-1111-4111-8111-111111111111', $2, 'LESSON_COMPLETED', 1, 'c1', '{"i":1}',
               decode(repeat('aa', 32), 'hex'), now() - make_interval(days => $3::int), now() - make_interval(days => $3::int), 'UTC',
               (now() - make_interval(days => $3::int))::date)
       RETURNING id, server_seq`,
    [userId, i, effectiveDaysAgo],
  );
const mkProgress = async (userId, events = 3, xp = 120) => {
  await mig.query(
    `INSERT INTO user_progress_state (user_id, xp_total, streak_current, streak_best, streak_last_date, daily_goal_xp, state_version)
     VALUES ($1, $2, 4, 6, current_date, 30, 5)`,
    [userId, xp],
  );
  await mig.query(
    `INSERT INTO daily_activity (user_id, local_date, xp) VALUES ($1, current_date, 40)`,
    [userId],
  );
  await mig.query(
    `INSERT INTO lesson_progress (user_id, lesson_id, completions) VALUES ($1, 'u01.l01', 1)`,
    [userId],
  );
  await mig.query(
    `INSERT INTO review_cards (user_id, card_id, easiness, interval_days, repetitions, due_at) VALUES ($1, 'u01.c01', 2.5, 1, 1, now())`,
    [userId],
  );
  const evs = [];
  for (let i = 1; i <= events; i++) evs.push(await mkEvent(userId, i));
  return evs;
};

// ---- chamadas ao back-office
const boCall = async (fn, args) => {
  const ph = args.map((_, i) => `$${i + 1}`).join(', ');
  const client = OPS_FNS.includes(fn) ? ops : SCHED_FNS.includes(fn) ? sched : bo;
  return (await client.query(`SELECT cifrai.${fn}(${ph}) AS r`, args)).rows[0].r;
};
const act = (fn, adminId, sessionId, target, reason = REASON, extra = []) =>
  boCall(fn, [adminId, sessionId, target, reason, req(), IP, UA, ...extra]);
const auditRows = async (where, params) =>
  (
    await mig.query(
      `SELECT action, result, target_user_id, reason, details::jsonb AS details, admin_id, request_id, expunged_at FROM admin_audit_log WHERE ${where} ORDER BY chain_seq`,
      params,
    )
  ).rows;

const created = { users: [], admins: [] };
const sqlTriggers = [];
try {
  // =====================================================================================================================
  // 1. Privilegios de EXECUTE e varredura de pg_proc
  // =====================================================================================================================
  const fnList = (
    await mig.query(
      `SELECT p.oid::regprocedure::text AS sig, p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'cifrai' AND (p.proname LIKE 'bo\\_%' OR p.proname LIKE 'sync\\_%' OR p.proname LIKE 'int\\_%')
        ORDER BY p.proname`,
    )
  ).rows;
  const boFns = fnList.filter((f) => f.proname.startsWith('bo_'));
  const syncFns = fnList.filter((f) => f.proname.startsWith('sync_'));
  const intFns = fnList.filter((f) => f.proname.startsWith('int_'));
  check(
    'existem funcoes bo_*, sync_* e int_*',
    boFns.length === 28 && syncFns.length === 3 && intFns.length >= 5,
    `${boFns.length}/${syncFns.length}/${intFns.length}`,
  );
  const priv = async (c, role, sig) =>
    (await c.query('SELECT has_function_privilege($1, $2, $3) AS p', [role, sig, 'EXECUTE']))
      .rows[0].p;
  const opsRoleExists =
    (await num(
      mig,
      `SELECT count(*) AS n FROM pg_roles WHERE rolname = 'cifrai_backoffice_ops'`,
    )) === 1;
  check(
    'papel cifrai_backoffice_ops existe (infra) e nao e superusuario',
    opsRoleExists &&
      !(
        await one(
          mig,
          `SELECT rolsuper OR rolcreaterole OR rolcreatedb AS x FROM pg_roles WHERE rolname = 'cifrai_backoffice_ops'`,
        )
      ).x,
  );
  check(
    `as ${OPS_FNS.length} funcoes so-CLI existem`,
    OPS_FNS.every((n) => boFns.some((f) => f.proname === n)),
  );
  for (const f of boFns) {
    const cli = OPS_FNS.includes(f.proname);
    const sch = SCHED_FNS.includes(f.proname);
    const ok =
      (await priv(mig, 'cifrai_backoffice', f.sig)) === (!cli && !sch) &&
      (await priv(mig, 'cifrai_backoffice_ops', f.sig)) === cli &&
      (await priv(mig, 'cifrai_scheduler', f.sig)) === sch &&
      !(await priv(mig, 'cifrai_app', f.sig)) &&
      !(await priv(mig, 'public', f.sig));
    check(
      `EXECUTE ${cli ? 'so do ops (CLI)' : sch ? 'so do scheduler' : 'so do backoffice (API)'}: ${f.sig}`,
      ok,
    );
  }
  for (const f of syncFns) {
    const ok =
      (await priv(mig, 'cifrai_app', f.sig)) &&
      !(await priv(mig, 'cifrai_backoffice', f.sig)) &&
      !(await priv(mig, 'cifrai_backoffice_ops', f.sig)) &&
      !(await priv(mig, 'cifrai_scheduler', f.sig)) &&
      !(await priv(mig, 'public', f.sig));
    check(`EXECUTE so do app: ${f.sig}`, ok);
  }
  for (const f of intFns) {
    const ok =
      !(await priv(mig, 'cifrai_app', f.sig)) &&
      !(await priv(mig, 'cifrai_backoffice', f.sig)) &&
      !(await priv(mig, 'cifrai_backoffice_ops', f.sig)) &&
      !(await priv(mig, 'cifrai_scheduler', f.sig)) &&
      !(await priv(mig, 'public', f.sig));
    check(`EXECUTE de ninguem (auxiliar interna): ${f.sig}`, ok);
  }

  // A varredura abaixo e o criterio do ADR-0007 (decisao 2): FALHA se uma funcao do projeto nao fixar o search_path ou for
  // executavel por PUBLIC. Roda sobre todo schema do projeto (nao so bo_*), exclui funcoes de extensoes.
  const SCAN_SQL = `
    SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS fn,
           p.prosecdef AS definer,
           (NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c = 'search_path=pg_catalog, pg_temp')) AS bad_path,
           (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS public_exec,
           (p.prosecdef AND pg_get_userbyid(p.proowner) <> 'cifrai_mig') AS bad_owner,
           (p.prosecdef AND p.prosrc ~* '\\mEXECUTE\\M') AS dynamic_sql
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
       AND p.prokind = 'f'`;
  const scan = async (c) =>
    (await c.query(SCAN_SQL)).rows.filter(
      (r) => r.bad_path || r.public_exec || r.bad_owner || r.dynamic_sql,
    );
  const all = (await mig.query(SCAN_SQL)).rows;
  check(
    'pg_proc: ha funcoes DEFINER do projeto na varredura',
    all.filter((r) => r.definer).length >= 27,
    `n=${all.length}`,
  );
  const violations = await scan(mig);
  check(
    'pg_proc: toda funcao do projeto fixa search_path = pg_catalog, pg_temp, nao e executavel por PUBLIC, DEFINER do dono sem SQL dinamico',
    violations.length === 0,
    JSON.stringify(violations),
  );
  // Prova de que a varredura FALHA quando deveria (funcao ruim criada e revertida).
  await mig.query('BEGIN');
  await mig.query(
    `CREATE FUNCTION cifrai.zz_bad_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$`,
  );
  const bad = await scan(mig);
  check(
    'pg_proc: a varredura detecta DEFINER sem search_path e executavel por PUBLIC',
    bad.some((r) => r.fn.includes('zz_bad_definer') && r.bad_path && r.public_exec),
    JSON.stringify(bad),
  );
  await mig.query('ROLLBACK');
  check('pg_proc: a funcao ruim de teste foi revertida', (await scan(mig)).length === 0);

  await expectErr(
    bo,
    'backoffice nao executa sync_get_reset_state',
    'SELECT * FROM cifrai.sync_get_reset_state($1)',
    [randomUUID()],
    '42501',
  );
  await expectErr(
    bo,
    'backoffice nao executa int_audit_write',
    "SELECT cifrai.int_audit_write(NULL, 'x', NULL, NULL, NULL, NULL, NULL, 'ok', '{}')",
    [],
    '42501',
  );
  await expectErr(
    app,
    'app nao executa bo_revoke_sessions',
    'SELECT cifrai.bo_revoke_sessions($1, $2, $3, $4, $5, $6, $7)',
    [randomUUID(), randomUUID(), randomUUID(), REASON, 'x', IP, UA],
    '42501',
  );
  await expectErr(
    app,
    'app nao executa bo_login_lookup',
    'SELECT * FROM cifrai.bo_login_lookup($1)',
    ['a@b.c'],
    '42501',
  );
  await expectErr(
    bo,
    'backoffice sem acesso direto a admin_accounts',
    'SELECT password_hash FROM cifrai.admin_accounts',
    [],
    '42501',
  );
  await expectErr(
    bo,
    'backoffice sem acesso direto a admin_sessions',
    'SELECT token_hash FROM cifrai.admin_sessions',
    [],
    '42501',
  );
  await expectErr(
    app,
    'app sem acesso direto a progress_resets',
    'SELECT id FROM cifrai.progress_resets LIMIT 1',
    [],
    '42501',
  );

  // =====================================================================================================================
  // 2. Login do admin (bo_login_*, bo_session_*, bo_totp_*, bo_recovery_*, bo_account_*)
  // =====================================================================================================================
  const adminEmail = `${TAG}-admin@example.invalid`;
  const adminId = await boCall('bo_account_create', [
    adminEmail.toUpperCase(),
    'argon2-admin-fake',
    req(),
  ]);
  created.admins.push(adminId);
  let lk = (await bo.query('SELECT * FROM cifrai.bo_login_lookup($1)', [adminEmail])).rows[0];
  check(
    'bo_login_lookup acha por e-mail (minusculo), devolve password_hash e conta ainda inativa',
    lk?.admin_id === adminId &&
      lk.password_hash === 'argon2-admin-fake' &&
      lk.is_activated === false,
    JSON.stringify(lk),
  );
  check(
    'bo_login_lookup de e-mail desconhecido = 0 linhas',
    (await bo.query('SELECT * FROM cifrai.bo_login_lookup($1)', ['nao-existe@example.invalid']))
      .rowCount === 0,
  );
  const tokenHash = Buffer.alloc(32, 7);
  const sid0 = randomUUID();
  const denied0 = await boCall('bo_session_create', [adminId, sid0, tokenHash, req(), IP, UA]);
  check(
    'sessao de conta nao ativada e recusada (ADMIN_INACTIVE)',
    denied0.ok === false && denied0.code === 'ADMIN_INACTIVE',
  );
  check(
    'bo_account_activate ativa uma vez',
    (await boCall('bo_account_activate', [
      adminId,
      Buffer.from('enc'),
      ['rc-hash-1', 'rc-hash-2'],
      req(),
    ])) === true,
  );
  check(
    'bo_account_activate nao reativa',
    (await boCall('bo_account_activate', [adminId, Buffer.from('enc2'), [], req()])) === false,
  );
  lk = (await bo.query('SELECT * FROM cifrai.bo_login_lookup($1)', [adminEmail])).rows[0];
  check(
    'conta ativada; recovery codes gravados',
    lk.is_activated === true && lk.recovery_code_hashes.length === 2,
  );

  check(
    'TOTP: passo implausivel (muito no futuro) recusado',
    (await boCall('bo_totp_accept_step', [adminId, nowStep() + 1000])) === false,
  );
  check(
    'TOTP: passo atual aceito',
    (await boCall('bo_totp_accept_step', [adminId, nowStep()])) === true,
  );
  check(
    'TOTP: replay do mesmo passo recusado',
    (await boCall('bo_totp_accept_step', [adminId, nowStep()])) === false,
  );
  check(
    'TOTP: passo menor que o ultimo aceito recusado',
    (await boCall('bo_totp_accept_step', [adminId, nowStep() - 1])) === false,
  );

  const s1 = await boCall('bo_session_create', [adminId, sid0, tokenHash, req(), IP, UA]);
  const idleMs = new Date(s1.expires_at) - Date.now();
  const absMs = new Date(s1.absolute_expires_at) - Date.now();
  check(
    'bo_session_create: ociosa ~15 min e absoluta ~8 h (fixas no banco)',
    s1.ok &&
      idleMs > 14 * 60e3 &&
      idleMs <= 15 * 60e3 + 5e3 &&
      absMs > 7.9 * 3600e3 &&
      absMs <= 8 * 3600e3 + 5e3,
    JSON.stringify(s1),
  );
  const v1 = (await bo.query('SELECT * FROM cifrai.bo_session_validate($1)', [tokenHash])).rows[0];
  check(
    'bo_session_validate acha a sessao (role owner, sem step-up)',
    v1?.session_id === sid0 && v1.admin_role === 'owner' && v1.stepup_at === null,
    JSON.stringify(v1),
  );
  check(
    'bo_session_validate de token desconhecido = 0 linhas',
    (await bo.query('SELECT * FROM cifrai.bo_session_validate($1)', [Buffer.alloc(32, 9)]))
      .rowCount === 0,
  );
  await mig.query(
    `UPDATE admin_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`,
    [sid0],
  );
  check(
    'sessao ociosa expirada nao valida',
    (await bo.query('SELECT * FROM cifrai.bo_session_validate($1)', [tokenHash])).rowCount === 0,
  );
  await mig.query(
    `UPDATE admin_sessions SET expires_at = now() + interval '10 minutes' WHERE id = $1`,
    [sid0],
  );
  await mig.query(`UPDATE admin_sessions SET absolute_expires_at = created_at WHERE id = $1`, [
    sid0,
  ]);
  check(
    'sessao com limite absoluto vencido nao valida',
    (await bo.query('SELECT * FROM cifrai.bo_session_validate($1)', [tokenHash])).rowCount === 0,
  );
  await mig.query(
    `UPDATE admin_sessions SET absolute_expires_at = created_at + interval '8 hours' WHERE id = $1`,
    [sid0],
  );
  check(
    'sessao volta a validar (renova janela ociosa)',
    (await bo.query('SELECT * FROM cifrai.bo_session_validate($1)', [tokenHash])).rowCount === 1,
  );

  const st0 = await boCall('bo_session_stepup', [adminId, sid0, nowStep(), req(), IP, UA]);
  check(
    'step-up com o passo ja usado no login e recusado (anti-replay)',
    st0.ok === false && st0.code === 'TOTP_REJECTED',
    JSON.stringify(st0),
  );
  const st1 = await boCall('bo_session_stepup', [adminId, sid0, nowStep() + 1, req(), IP, UA]);
  check('step-up com o proximo passo e aceito', st1.ok === true, JSON.stringify(st1));
  check(
    'step-up grava stepup_at',
    (await one(mig, 'SELECT stepup_at IS NOT NULL AS ok FROM admin_sessions WHERE id = $1', [sid0]))
      .ok,
  );
  const stOther = await boCall('bo_session_stepup', [
    randomUUID(),
    sid0,
    nowStep() + 1,
    req(),
    IP,
    UA,
  ]);
  check(
    'step-up com admin_id que nao e dono da sessao = SESSION_INVALID',
    stOther.code === 'SESSION_INVALID',
  );

  await expectErr(
    bo,
    'bo_login_record_attempt recusa desfecho invalido (CA110)',
    'SELECT cifrai.bo_login_record_attempt($1, $2, $3, $4, $5)',
    [adminId, 'senha-123', req(), IP, UA],
    'CA110',
  );
  check(
    'bo_login_record_attempt grava auditoria denied sem e-mail',
    (await boCall('bo_login_record_attempt', [adminId, 'bad_password', req(), IP, UA])) > 0,
  );
  check(
    'bo_login_record_attempt aceita admin desconhecido (admin_id NULL)',
    (await boCall('bo_login_record_attempt', [null, 'unknown_admin', req(), IP, UA])) > 0,
  );
  check(
    'recovery code: consome hash existente uma vez',
    (await boCall('bo_recovery_code_consume', [adminId, 'rc-hash-1', req(), IP, UA])) === true,
  );
  check(
    'recovery code: segunda vez recusada',
    (await boCall('bo_recovery_code_consume', [adminId, 'rc-hash-1', req(), IP, UA])) === false,
  );
  check(
    'recovery code: hash desconhecido recusado',
    (await boCall('bo_recovery_code_consume', [adminId, 'outro', req(), IP, UA])) === false,
  );

  // Sessoes de apoio para as acoes: owner COM step-up (sidOk), owner SEM step-up (sidNoStep), viewer com step-up (sidViewer)
  const newSession = async (aId, stepup) => {
    const sid = randomUUID();
    const r = await boCall('bo_session_create', [
      aId,
      sid,
      Buffer.from(
        randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
        'hex',
      ).subarray(0, 32),
      req(),
      IP,
      UA,
    ]);
    if (!r.ok) throw new Error(`sessao nao criada: ${JSON.stringify(r)}`);
    if (stepup) await mig.query(`UPDATE admin_sessions SET stepup_at = now() WHERE id = $1`, [sid]);
    return sid;
  };
  const sidOk = await newSession(adminId, true);
  const sidNoStep = await newSession(adminId, false);
  const viewerId = await boCall('bo_account_create', [
    `${TAG}-viewer@example.invalid`,
    'argon2-viewer-fake',
    req(),
  ]);
  created.admins.push(viewerId);
  await boCall('bo_account_activate', [viewerId, Buffer.from('enc'), [], req()]);
  await mig.query(`UPDATE admin_accounts SET role = 'viewer' WHERE id = $1`, [viewerId]);
  const sidViewer = await newSession(viewerId, true);

  // ---- bo_admin_get (V018, F1-26.6c)
  const adminGet = (a, s) => boCall('bo_admin_get', [a, s, req(), IP, UA]);
  const ag = await adminGet(adminId, sidOk);
  check(
    'bo_admin_get: sessao valida devolve e-mail, papel, segredo TOTP cifrado e step-up',
    ag.ok === true &&
      ag.admin_id === adminId &&
      ag.email === adminEmail.toLowerCase() &&
      ag.role === 'owner' &&
      ag.totp_secret_enc_b64 === Buffer.from('enc').toString('base64') &&
      ag.stepup_at !== null,
    JSON.stringify(ag),
  );
  check(
    'bo_admin_get: sem step-up devolve stepup_at null; nao vaza hash de senha nem recovery codes',
    (await adminGet(adminId, sidNoStep)).stepup_at === null &&
      !JSON.stringify(ag).includes('argon2') &&
      !JSON.stringify(ag).includes('rc-hash') &&
      !('password_hash' in ag) &&
      !('recovery_code_hashes' in ag),
  );
  check(
    'bo_admin_get: viewer devolve role viewer',
    (await adminGet(viewerId, sidViewer)).role === 'viewer',
  );
  const nAudBefore = await num(
    mig,
    `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'admin.get'`,
  );
  const agDenied = [
    ['sessao inexistente', await adminGet(adminId, randomUUID())],
    ['sessao de outro admin', await adminGet(adminId, sidViewer)],
    ['admin inexistente', await adminGet(randomUUID(), sidOk)],
  ];
  for (const [n, r] of agDenied)
    check(
      `bo_admin_get: ${n} recusada SESSION_INVALID`,
      r.ok === false && r.code === 'SESSION_INVALID',
      JSON.stringify(r),
    );
  const sidExp = await newSession(adminId, false);
  const sidRev = await newSession(adminId, false);
  const sidAbs = await newSession(adminId, false);
  await mig.query(
    `UPDATE admin_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`,
    [sidExp],
  );
  await mig.query(`UPDATE admin_sessions SET revoked_at = now() WHERE id = $1`, [sidRev]);
  await mig.query(
    `UPDATE admin_sessions SET created_at = now() - interval '9 hours', absolute_expires_at = now() - interval '1 second' WHERE id = $1`,
    [sidAbs],
  );
  for (const [n, sid] of [
    ['expirada (ociosa)', sidExp],
    ['revogada', sidRev],
    ['expirada (absoluta)', sidAbs],
  ]) {
    const r = await adminGet(adminId, sid);
    check(
      `bo_admin_get: sessao ${n} recusada`,
      r.ok === false && r.code === 'SESSION_INVALID',
      JSON.stringify(r),
    );
  }
  const inactiveId = await boCall('bo_account_create', [
    `${TAG}-inativo@example.invalid`,
    'argon2-x',
    req(),
  ]);
  created.admins.push(inactiveId);
  await boCall('bo_account_activate', [inactiveId, Buffer.from('enc'), [], req()]);
  const sidInact = await newSession(inactiveId, false);
  check(
    'bo_admin_get: admin ativo antes de desativar',
    (await adminGet(inactiveId, sidInact)).ok === true,
  );
  await mig.query(`UPDATE admin_accounts SET disabled_at = now() WHERE id = $1`, [inactiveId]);
  const rInact = await adminGet(inactiveId, sidInact);
  check(
    'bo_admin_get: admin desativado recusado',
    rInact.ok === false && rInact.code === 'SESSION_INVALID',
    JSON.stringify(rInact),
  );
  check(
    'bo_admin_get: cada recusa gravou auditoria denied (7) e o sucesso nao grava',
    (await num(mig, `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'admin.get'`)) -
      nAudBefore ===
      7 &&
      (await num(
        mig,
        `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'admin.get' AND result <> 'denied'`,
      )) === 0,
  );
  const appErr = await errOf(app, 'SELECT cifrai.bo_admin_get($1, $2, $3, $4, $5)', [
    adminId,
    sidOk,
    req(),
    IP,
    UA,
  ]);
  check('bo_admin_get: cifrai_app sem EXECUTE (42501)', appErr?.code === '42501', appErr?.message);

  // ---- bo_audit_list e bo_metrics_daily (V019, F1-26.6e)
  const alist = (a, s, o = {}) =>
    boCall('bo_audit_list', [
      a,
      s,
      o.limit ?? null,
      o.before ?? null,
      o.action ?? null,
      o.result ?? null,
      o.target ?? null,
      req(),
      IP,
      UA,
    ]);
  const HASH_KEYS = [
    'prev_hash',
    'row_hash',
    'pii_salt',
    'pii_digest',
    'details',
    'ip',
    'user_agent',
  ];
  const nReadBefore = await num(
    mig,
    `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'admin.read' AND details::jsonb ->> 'scope' = 'audit_log'`,
  );
  const al1 = await alist(adminId, sidOk, { limit: 5 });
  check(
    'bo_audit_list: devolve 5 itens com os campos da tela e next_cursor',
    al1.ok === true &&
      al1.items.length === 5 &&
      al1.next_cursor !== null &&
      [
        'chain_seq',
        'occurred_at',
        'admin_id',
        'admin_email',
        'action',
        'target_user_id',
        'result',
        'reason',
        'request_id',
      ].every((k) => k in al1.items[0]),
    JSON.stringify(al1).slice(0, 300),
  );
  check(
    'bo_audit_list: nenhum campo de hash/sal/digest/details/ip/ua no JSON (canarios)',
    al1.items.every((it) => HASH_KEYS.every((k) => !(k in it))) &&
      !/prev_hash|row_hash|pii_salt|pii_digest/.test(JSON.stringify(al1)),
  );
  const aHexRow = await one(
    mig,
    `SELECT encode(row_hash, 'hex') AS rh, encode(pii_digest, 'hex') AS pd, pii_salt::text AS ps FROM admin_audit_log ORDER BY chain_seq DESC LIMIT 1`,
  );
  const alAll = JSON.stringify(await alist(adminId, sidOk, { limit: 100 }));
  check(
    'bo_audit_list: valores reais de row_hash/pii_digest/pii_salt nao aparecem',
    !alAll.includes(aHexRow.rh) && !alAll.includes(aHexRow.pd) && !alAll.includes(aHexRow.ps),
  );
  check(
    'bo_audit_list: ordem chain_seq decrescente e admin_email resolvido',
    al1.items.every(
      (it, i) => i === 0 || Number(it.chain_seq) < Number(al1.items[i - 1].chain_seq),
    ) &&
      (await alist(adminId, sidOk, { limit: 100, action: 'admin.read' })).items.some(
        (it) => it.admin_email === adminEmail.toLowerCase(),
      ),
  );
  // cursor estavel: paginar tudo em paginas de 7, sem repeticao nem buraco, mesmo com linhas novas entrando no meio
  const seen = [];
  let cur = null;
  let pages = 0;
  let injected = false;
  const snapTop = Number((await one(mig, 'SELECT max(chain_seq) AS n FROM admin_audit_log')).n);
  do {
    const r = await alist(adminId, sidOk, { limit: 7, before: cur ?? snapTop + 1 });
    if (!r.ok) throw new Error(`paginacao: ${JSON.stringify(r)}`);
    r.items.forEach((it) => seen.push(Number(it.chain_seq)));
    cur = r.next_cursor === null ? null : Number(r.next_cursor);
    pages++;
    if (!injected) {
      injected = true;
      await boCall('bo_login_record_attempt', [null, 'unknown_admin', req(), IP, UA]);
    }
  } while (cur !== null && pages < 400);
  const expectSeq = (
    await mig.query(
      'SELECT chain_seq FROM admin_audit_log WHERE chain_seq <= $1 ORDER BY chain_seq DESC',
      [snapTop],
    )
  ).rows.map((r) => Number(r.chain_seq));
  check(
    `bo_audit_list: cursor estavel (${pages} paginas, ${seen.length} linhas, sem repeticao/buraco com insercao no meio)`,
    JSON.stringify(seen) === JSON.stringify(expectSeq),
    `${seen.length} vs ${expectSeq.length}`,
  );
  const alT = await alist(adminId, sidOk, { limit: 100, action: 'admin.disable_user' });
  check(
    'bo_audit_list: filtros por acao e resultado',
    alT.ok &&
      alT.items.every((it) => it.action === 'admin.disable_user') &&
      (await alist(adminId, sidOk, { limit: 100, result: 'denied' })).items.every(
        (it) => it.result === 'denied',
      ),
  );
  check(
    'bo_audit_list: a leitura foi auditada (admin.read scope audit_log)',
    (await num(
      mig,
      `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'admin.read' AND result = 'ok' AND details::jsonb ->> 'scope' = 'audit_log'`,
    )) > nReadBefore,
  );
  const nDen0 = await num(
    mig,
    `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'admin.read' AND result = 'denied'`,
  );
  const alDen = [
    ['sessao inexistente', await alist(adminId, randomUUID())],
    ['sessao de outro admin', await alist(adminId, sidViewer)],
    ['sessao revogada', await alist(adminId, sidRev)],
    ['sessao expirada', await alist(adminId, sidExp)],
  ];
  for (const [n, r] of alDen)
    check(
      `bo_audit_list: ${n} recusada SESSION_INVALID sem dados`,
      r.ok === false && r.code === 'SESSION_INVALID' && !('items' in r),
      JSON.stringify(r),
    );
  const alBad = [
    await alist(adminId, sidOk, { limit: 0 }),
    await alist(adminId, sidOk, { limit: 101 }),
    await alist(adminId, sidOk, { result: 'x' }),
    await alist(adminId, sidOk, { before: 0 }),
    await alist(adminId, sidOk, { action: 'a'.repeat(65) }),
  ];
  check(
    'bo_audit_list: argumentos invalidos recusados INVALID_ARGUMENT',
    alBad.every((r) => r.ok === false && r.code === 'INVALID_ARGUMENT'),
    JSON.stringify(alBad),
  );
  check(
    'bo_audit_list: cada recusa gravou auditoria denied (4 sessao + 5 argumento) e a viewer le (sessao sem step-up)',
    (await num(
      mig,
      `SELECT count(*) AS n FROM admin_audit_log WHERE action = 'admin.read' AND result = 'denied'`,
    )) -
      nDen0 ===
      9 && (await alist(viewerId, sidViewer, { limit: 3 })).ok === true,
  );
  check(
    'bo_audit_list: o backoffice continua sem SELECT na tabela base',
    (await errOf(bo, 'SELECT chain_seq FROM cifrai.admin_audit_log LIMIT 1'))?.code === '42501',
  );
  const alApp = await errOf(
    app,
    'SELECT cifrai.bo_audit_list($1, $2, NULL, NULL, NULL, NULL, NULL, $3, $4, $5)',
    [adminId, sidOk, req(), IP, UA],
  );
  check('bo_audit_list: cifrai_app sem EXECUTE (42501)', alApp?.code === '42501', alApp?.message);
  check(
    'bo_audit_list e bo_metrics_daily: PUBLIC sem EXECUTE',
    !(await priv(
      mig,
      'public',
      'cifrai.bo_audit_list(uuid, uuid, integer, bigint, text, text, uuid, text, inet, text)',
    )) && !(await priv(mig, 'public', 'cifrai.bo_metrics_daily(date, date)')),
  );

  // metricas: mesma saida da view na mesma janela, janela invalida recusada, cifrai_app sem acesso
  const mu = [];
  for (const [i, d] of ['2001-03-02', '2001-03-02', '2001-03-05', '2001-03-09'].entries()) {
    const id = await mkUser(`m${i}`);
    created.users.push(id);
    mu.push(id);
    await mig.query(
      `UPDATE users SET created_at = ($2::date + time '23:59:59')::timestamp AT TIME ZONE 'UTC' WHERE id = $1`,
      [id, d],
    );
    await mig.query(
      `INSERT INTO daily_activity (user_id, local_date, xp, lessons_completed) VALUES ($1, $2, $3, $4), ($1, '2001-03-12', 7, 1)`,
      [id, d, 10 * (i + 1), i],
    );
  }
  await mig.query(`UPDATE users SET created_at = '2001-03-10 00:00:00+00' WHERE id = $1`, [mu[3]]);
  const norm = (rows) =>
    JSON.stringify(
      rows.map((r) => [
        r.day,
        Number(r.signups),
        Number(r.active_users),
        Number(r.xp),
        Number(r.lessons_completed),
      ]),
    );
  for (const [f, t] of [
    ['2001-03-01', '2001-03-31'],
    ['2001-03-02', '2001-03-02'],
    ['2001-03-09', '2001-03-10'],
    ['2001-03-10', '2001-03-11'],
    ['2000-01-01', '2000-01-31'],
  ]) {
    const viaFn = (
      await bo.query(
        'SELECT day::text AS day, signups, active_users, xp, lessons_completed FROM cifrai.bo_metrics_daily($1::date, $2::date)',
        [f, t],
      )
    ).rows;
    const viaView = (
      await bo.query(
        'SELECT day::text AS day, signups, active_users, xp, lessons_completed FROM cifrai.admin_v_metrics_daily WHERE day >= $1::date AND day <= $2::date ORDER BY day',
        [f, t],
      )
    ).rows;
    check(
      `bo_metrics_daily == admin_v_metrics_daily em ${f}..${t} (${viaFn.length} dias)`,
      norm(viaFn) === norm(viaView),
      `${norm(viaFn)} vs ${norm(viaView)}`,
    );
  }
  const mWin = (
    await bo.query(
      `SELECT day::text AS day, signups, active_users FROM cifrai.bo_metrics_daily('2001-03-01', '2001-03-31')`,
    )
  ).rows;
  check(
    'bo_metrics_daily: borda UTC (23:59:59 conta no dia; 00:00:00 do dia seguinte no outro) e dias ordenados',
    Number(mWin.find((r) => r.day === '2001-03-02')?.signups) === 2 &&
      Number(mWin.find((r) => r.day === '2001-03-10')?.signups) === 1 &&
      mWin.every((r, i) => i === 0 || mWin[i - 1].day < r.day),
    JSON.stringify(mWin),
  );
  for (const [n, f, t] of [
    ['NULL', null, '2001-03-01'],
    ['invertida', '2001-03-02', '2001-03-01'],
    ['367 dias', '2001-01-01', '2002-01-02'],
  ])
    await expectErr(
      bo,
      `bo_metrics_daily: janela ${n} recusada (CA401)`,
      'SELECT * FROM cifrai.bo_metrics_daily($1::date, $2::date)',
      [f, t],
      'CA401',
    );
  check(
    'bo_metrics_daily: 366 dias aceita',
    (await errOf(bo, 'SELECT * FROM cifrai.bo_metrics_daily($1::date, $2::date)', [
      '2001-01-01',
      '2002-01-01',
    ])) === null,
  );
  const mApp = await errOf(
    app,
    `SELECT * FROM cifrai.bo_metrics_daily('2001-03-01', '2001-03-02')`,
  );
  check('bo_metrics_daily: cifrai_app sem EXECUTE (42501)', mApp?.code === '42501', mApp?.message);

  // =====================================================================================================================
  // 3. Recusas (denied): auditam e nao mexem em nada
  // =====================================================================================================================
  const u1 = await mkUser('u1');
  created.users.push(u1);
  const evs1 = await mkProgress(u1, 3, 120);
  await mkSession(u1);
  await mkSession(u1);
  const activeSessions = (id) =>
    num(mig, 'SELECT count(*) AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL', [id]);
  check('prep: u1 tem 2 sessoes ativas', (await activeSessions(u1)) === 2);

  const d1 = await act('bo_revoke_sessions', adminId, sidNoStep, u1);
  check(
    'sem step-up: STEP_UP_REQUIRED',
    d1.ok === false && d1.code === 'STEP_UP_REQUIRED',
    JSON.stringify(d1),
  );
  const d2 = await act('bo_revoke_sessions', adminId, sidOk, u1, 'curto');
  check('motivo curto: REASON_INVALID', d2.code === 'REASON_INVALID');
  const d2b = await act('bo_revoke_sessions', adminId, sidOk, u1, 'x'.repeat(501));
  check('motivo > 500: REASON_INVALID', d2b.code === 'REASON_INVALID');
  const d2c = await act('bo_revoke_sessions', adminId, sidOk, u1, null);
  check('motivo ausente: REASON_INVALID', d2c.code === 'REASON_INVALID');
  const d2d = await act('bo_revoke_sessions', adminId, sidOk, u1, '          ');
  check('motivo so de espacos: REASON_INVALID', d2d.code === 'REASON_INVALID');
  const d3 = await act('bo_revoke_sessions', adminId, sidOk, randomUUID());
  check('alvo inexistente: USER_NOT_FOUND', d3.code === 'USER_NOT_FOUND');
  const d4 = await act('bo_revoke_sessions', viewerId, sidViewer, u1);
  check('role viewer: FORBIDDEN', d4.code === 'FORBIDDEN');
  const d5 = await act('bo_revoke_sessions', adminId, randomUUID(), u1);
  check('sessao inexistente: SESSION_INVALID', d5.code === 'SESSION_INVALID');
  const d6 = await act('bo_revoke_sessions', viewerId, sidOk, u1);
  check('sessao de outro admin: SESSION_INVALID', d6.code === 'SESSION_INVALID');
  await mig.query(
    `UPDATE admin_sessions SET stepup_at = now() - interval '6 minutes' WHERE id = $1`,
    [sidOk],
  );
  const d7 = await act('bo_revoke_sessions', adminId, sidOk, u1);
  check('step-up de 6 min atras: STEP_UP_REQUIRED', d7.code === 'STEP_UP_REQUIRED');
  await mig.query(
    `UPDATE admin_sessions SET stepup_at = now() - interval '4 minutes' WHERE id = $1`,
    [sidOk],
  );
  check('recusas nao revogaram nada', (await activeSessions(u1)) === 2);
  const denied = await auditRows(
    `action = 'admin.revoke_sessions' AND result = 'denied' AND admin_id IS NOT NULL AND target_user_id = $1`,
    [u1],
  );
  check(
    'cada recusa com alvo existente gerou auditoria denied (>= 7)',
    denied.length >= 7,
    `n=${denied.length}`,
  );
  check(
    'auditoria denied guarda o codigo em details',
    denied.every((r) => typeof r.details.code === 'string'),
  );

  // =====================================================================================================================
  // 4. Revogar sessoes, desativar/reativar
  // =====================================================================================================================
  const r1 = await act('bo_revoke_sessions', adminId, sidOk, u1);
  check(
    'revogar sessoes (step-up de 4 min): ok, 2 revogadas',
    r1.ok === true && r1.revoked === 2,
    JSON.stringify(r1),
  );
  check('sessoes de u1 revogadas', (await activeSessions(u1)) === 0);
  check(
    'evento sessions_revoked gravado para o usuario',
    (await num(
      mig,
      `SELECT count(*) AS n FROM user_auth_events WHERE user_id = $1 AND event_type = 'sessions_revoked'`,
      [u1],
    )) === 1,
  );
  const a1 = (
    await auditRows(`action = 'admin.revoke_sessions' AND result = 'ok' AND target_user_id = $1`, [
      u1,
    ])
  )[0];
  check(
    'auditoria ok: motivo, alvo (uuid), contagem e request_id; sem e-mail',
    a1?.reason === REASON && a1.details.revoked === 2 && !JSON.stringify(a1).includes('@'),
    JSON.stringify(a1),
  );

  await mig.query(`UPDATE admin_sessions SET stepup_at = now() WHERE id = $1`, [sidOk]);
  await mkSession(u1);
  const dis1 = await act('bo_disable_user', adminId, sidOk, u1);
  check(
    'desativar: ok e revoga sessoes na mesma transacao',
    dis1.ok === true && dis1.revoked === 1 && (await activeSessions(u1)) === 0,
    JSON.stringify(dis1),
  );
  check(
    'users.disabled_at preenchido',
    (await one(mig, 'SELECT disabled_at IS NOT NULL AS ok FROM users WHERE id = $1', [u1])).ok,
  );
  check(
    'desativar de novo: ALREADY_DISABLED',
    (await act('bo_disable_user', adminId, sidOk, u1)).code === 'ALREADY_DISABLED',
  );
  check('reativar: ok', (await act('bo_enable_user', adminId, sidOk, u1)).ok === true);
  check(
    'users.disabled_at limpo',
    (await one(mig, 'SELECT disabled_at IS NULL AS ok FROM users WHERE id = $1', [u1])).ok,
  );
  check(
    'reativar de novo: NOT_DISABLED',
    (await act('bo_enable_user', adminId, sidOk, u1)).code === 'NOT_DISABLED',
  );

  // =====================================================================================================================
  // 5. Limpar progresso + funcoes do sync + desfazer
  // =====================================================================================================================
  const before = await one(
    mig,
    'SELECT xp_total, state_version, progress_epoch FROM user_progress_state WHERE user_id = $1',
    [u1],
  );
  const rs = await act('bo_reset_progress', adminId, sidOk, u1);
  check(
    'reset: ok com contagens',
    rs.ok === true &&
      rs.event_count === 3 &&
      rs.xp_before === 120 &&
      rs.progress_epoch === before.progress_epoch + 1,
    JSON.stringify(rs),
  );
  check(
    'reset: progress_events do usuario zerado',
    (await num(mig, 'SELECT count(*) AS n FROM progress_events WHERE user_id = $1', [u1])) === 0,
  );
  check(
    'reset: 3 eventos no arquivo (nao orfaos) com o server_seq original',
    (await num(
      mig,
      'SELECT count(*) AS n FROM progress_events_archive WHERE user_id = $1 AND reset_id = $2 AND NOT orphaned_by_reset AND server_seq = ANY($3::bigint[])',
      [u1, rs.reset_id, evs1.map((e) => e.server_seq)],
    )) === 3,
  );
  check(
    'reset: projecoes apagadas',
    (await num(
      mig,
      `SELECT (SELECT count(*) FROM daily_activity WHERE user_id = $1) + (SELECT count(*) FROM lesson_progress WHERE user_id = $1) + (SELECT count(*) FROM review_cards WHERE user_id = $1) AS n`,
      [u1],
    )) === 0,
  );
  const afterReset = await one(
    mig,
    'SELECT xp_total, streak_current, streak_best, streak_last_date, daily_goal_xp, state_version, progress_epoch, rebuild_pending FROM user_progress_state WHERE user_id = $1',
    [u1],
  );
  check(
    'reset: estado zerado, epoch e state_version +1, daily_goal_xp preservado',
    afterReset.xp_total === 0 &&
      afterReset.streak_current === 0 &&
      afterReset.streak_best === 0 &&
      afterReset.streak_last_date === null &&
      afterReset.daily_goal_xp === 30 &&
      Number(afterReset.state_version) === Number(before.state_version) + 1 &&
      afterReset.progress_epoch === before.progress_epoch + 1 &&
      afterReset.rebuild_pending === false,
    JSON.stringify(afterReset),
  );
  const resetRow = await one(
    mig,
    'SELECT source, event_count, xp_before, undone_at, purged_at, reset_at FROM progress_resets WHERE id = $1',
    [rs.reset_id],
  );
  check(
    'reset: linha em progress_resets (source admin)',
    resetRow.source === 'admin' &&
      resetRow.event_count === 3 &&
      resetRow.xp_before === 120 &&
      resetRow.undone_at === null,
  );
  const ra = (
    await auditRows(`action = 'admin.reset_progress' AND result = 'ok' AND target_user_id = $1`, [
      u1,
    ])
  )[0];
  check(
    'reset: auditoria ok com reset_id e contagens',
    ra && ra.details.reset_id === Number(rs.reset_id) && ra.details.event_count === 3,
  );

  // funcoes do sync (cifrai_app)
  const rst = (await app.query('SELECT * FROM cifrai.sync_get_reset_state($1)', [u1])).rows[0];
  check(
    'sync_get_reset_state: epoch, corte = reset_at, sem rebuild pendente',
    rst.progress_epoch === afterReset.progress_epoch &&
      new Date(rst.reset_cutoff).getTime() === new Date(resetRow.reset_at).getTime() &&
      rst.rebuild_pending === false,
    JSON.stringify(rst),
  );
  const stNone = (await app.query('SELECT * FROM cifrai.sync_get_reset_state($1)', [randomUUID()]))
    .rows[0];
  check(
    'sync_get_reset_state de usuario sem estado: epoch 0, sem corte',
    stNone.progress_epoch === 0 && stNone.reset_cutoff === null && stNone.rebuild_pending === false,
  );
  const arch = (
    await app.query('SELECT * FROM cifrai.sync_archived_event_ids($1, $2::uuid[])', [
      u1,
      [evs1[0].id, randomUUID()],
    ])
  ).rows.map((r) => r.sync_archived_event_ids);
  check(
    'sync_archived_event_ids devolve so os ids arquivados do usuario',
    arch.length === 1 && arch[0] === evs1[0].id,
  );
  check(
    'sync_archived_event_ids nao vaza arquivo de outro usuario',
    (
      await app.query('SELECT * FROM cifrai.sync_archived_event_ids($1, $2::uuid[])', [
        randomUUID(),
        [evs1[0].id],
      ])
    ).rowCount === 0,
  );

  const orphanId = randomUUID();
  const orphanArgs = (u, ids) => [
    u,
    ids,
    ids.map(() => '22222222-2222-4222-8222-222222222222'),
    ids.map((_, i) => 900 + i),
    ids.map(() => 'LESSON_COMPLETED'),
    ids.map(() => 1),
    ids.map(() => 'c1'),
    ids.map(() => null),
    ids.map(() => '{"o":1}'),
    ids.map(() => Buffer.alloc(32, 0xbb)),
    ids.map(() => new Date()),
    ids.map(() => new Date()),
    ids.map(() => 'UTC'),
    ids.map(() => '2026-12-05'),
    ids.map(() => false),
    ids.map(() => null),
  ];
  const ORPHAN_SQL = `SELECT cifrai.sync_archive_orphan_events($1::uuid, $2::uuid[], $3::uuid[], $4::bigint[], $5::text[], $6::int[], $7::text[], $8::text[], $9::text[], $10::bytea[], $11::timestamptz[], $12::timestamptz[], $13::text[], $14::date[], $15::boolean[], $16::uuid[]) AS n`;
  const nOrph = (await app.query(ORPHAN_SQL, orphanArgs(u1, [orphanId, evs1[0].id]))).rows[0].n;
  check(
    'sync_archive_orphan_events grava o orfao novo e ignora id ja arquivado (ON CONFLICT)',
    nOrph === 1,
    `n=${nOrph}`,
  );
  const orph = await one(
    mig,
    'SELECT orphaned_by_reset, server_seq, reset_id FROM progress_events_archive WHERE id = $1',
    [orphanId],
  );
  check(
    'orfao: orphaned_by_reset = true, sem server_seq, ligado ao reset ativo',
    orph.orphaned_by_reset === true &&
      orph.server_seq === null &&
      String(orph.reset_id) === String(rs.reset_id),
  );
  const bad2 = orphanArgs(u1, [randomUUID(), randomUUID()]);
  bad2[3] = [1];
  const e201 = await errOf(app, ORPHAN_SQL, bad2);
  check(
    'sync_archive_orphan_events recusa arrays de tamanhos diferentes (CA201)',
    e201?.code === 'CA201',
    e201?.message,
  );
  const huge = Array.from({ length: 1001 }, () => randomUUID());
  const e202 = await errOf(app, ORPHAN_SQL, orphanArgs(u1, huge));
  check(
    'sync_archive_orphan_events recusa lote > 1000 (CA202)',
    e202?.code === 'CA202',
    e202?.message,
  );
  const uNoReset = await mkUser('noreset');
  created.users.push(uNoReset);
  check(
    'sync_archive_orphan_events sem reset ativo grava 0',
    (await app.query(ORPHAN_SQL, orphanArgs(uNoReset, [randomUUID()]))).rows[0].n === 0,
  );
  const exp = await errOf(
    app,
    `INSERT INTO cifrai.progress_events_archive (id) VALUES (gen_random_uuid())`,
  );
  check('app continua sem INSERT direto no arquivo (42501)', exp?.code === '42501');

  // evento aceito depois do reset (simula o sync) + desfazer
  const postReset = await mkEvent(u1, 50);
  await mig.query(
    `UPDATE user_progress_state SET xp_total = 10, state_version = state_version + 1 WHERE user_id = $1`,
    [u1],
  );
  const dU1 = await boCall('bo_undo_progress_reset', [
    adminId,
    sidNoStep,
    rs.reset_id,
    REASON,
    req(),
    IP,
    UA,
  ]);
  check('desfazer sem step-up: STEP_UP_REQUIRED', dU1.code === 'STEP_UP_REQUIRED');
  const dU2 = await boCall('bo_undo_progress_reset', [
    adminId,
    sidOk,
    99999999,
    REASON,
    req(),
    IP,
    UA,
  ]);
  check(
    'desfazer reset inexistente: RESET_NOT_FOUND',
    dU2.code === 'RESET_NOT_FOUND',
    JSON.stringify(dU2),
  );
  const un = await boCall('bo_undo_progress_reset', [
    adminId,
    sidOk,
    rs.reset_id,
    REASON,
    req(),
    IP,
    UA,
  ]);
  check(
    'desfazer: ok, 3 restaurados, 1 orfao pendente, epoch +1, rebuild_pending',
    un.ok === true &&
      un.restored_events === 3 &&
      un.orphan_events === 1 &&
      un.progress_epoch === afterReset.progress_epoch + 1 &&
      un.rebuild_pending === true,
    JSON.stringify(un),
  );
  const back = (
    await mig.query(
      'SELECT id, server_seq FROM progress_events WHERE user_id = $1 ORDER BY server_seq',
      [u1],
    )
  ).rows;
  check(
    'desfazer: eventos antigos de volta com o server_seq original + o evento pos-reset preservado',
    back.length === 4 &&
      evs1.every((e) =>
        back.some((b) => b.id === e.id && String(b.server_seq) === String(e.server_seq)),
      ) &&
      back.some((b) => b.id === postReset.id),
  );
  check(
    'desfazer: arquivo nao-orfao esvaziado, orfao mantido para a conciliacao',
    (await num(
      mig,
      'SELECT count(*) AS n FROM progress_events_archive WHERE reset_id = $1 AND NOT orphaned_by_reset',
      [rs.reset_id],
    )) === 0 &&
      (await num(
        mig,
        'SELECT count(*) AS n FROM progress_events_archive WHERE reset_id = $1 AND orphaned_by_reset',
        [rs.reset_id],
      )) === 1,
  );
  const afterUndo = await one(
    mig,
    'SELECT progress_epoch, rebuild_pending, state_version FROM user_progress_state WHERE user_id = $1',
    [u1],
  );
  check(
    'desfazer: progress_epoch +1 e rebuild_pending = true no estado',
    afterUndo.progress_epoch === afterReset.progress_epoch + 1 &&
      afterUndo.rebuild_pending === true,
  );
  const rst2 = (await app.query('SELECT * FROM cifrai.sync_get_reset_state($1)', [u1])).rows[0];
  check(
    'sync_get_reset_state apos desfazer: sem corte (reset desfeito) e rebuild_pending',
    rst2.reset_cutoff === null && rst2.rebuild_pending === true,
  );
  check(
    'desfazer de novo: ALREADY_UNDONE',
    (await boCall('bo_undo_progress_reset', [adminId, sidOk, rs.reset_id, REASON, req(), IP, UA]))
      .code === 'ALREADY_UNDONE',
  );
  check(
    'reset desfeito nao recebe mais orfaos (grava 0)',
    (await app.query(ORPHAN_SQL, orphanArgs(u1, [randomUUID()]))).rows[0].n === 0,
  );

  // janela de 30 dias e purga
  const u2 = await mkUser('u2');
  created.users.push(u2);
  await mkProgress(u2, 2, 50);
  const rs2 = await act('bo_reset_progress', adminId, sidOk, u2);
  await mig.query(
    `UPDATE progress_resets SET reset_at = now() - interval '31 days' WHERE id = $1`,
    [rs2.reset_id],
  );
  const dW = await boCall('bo_undo_progress_reset', [
    adminId,
    sidOk,
    rs2.reset_id,
    REASON,
    req(),
    IP,
    UA,
  ]);
  check(
    'desfazer apos 30 dias: UNDO_WINDOW_EXPIRED',
    dW.code === 'UNDO_WINDOW_EXPIRED',
    JSON.stringify(dW),
  );

  // dados para a purga
  const u3 = await mkUser('u3');
  created.users.push(u3);
  await mig.query(
    `INSERT INTO user_auth_events (user_id, event_type, ip, user_agent, occurred_at) VALUES ($1, 'login_ok', '198.51.100.1', 'ua-old', now() - interval '91 days'), ($1, 'login_ok', '198.51.100.2', 'ua-new', now() - interval '1 day')`,
    [u3],
  );
  const bOld91 = await one(
    mig,
    `INSERT INTO sync_batches (user_id, device_id, ip, user_agent, received_at) VALUES ($1, gen_random_uuid(), '198.51.100.3', 'ua', now() - interval '91 days') RETURNING id`,
    [u3],
  );
  const bOld366 = await one(
    mig,
    `INSERT INTO sync_batches (user_id, device_id, ip, user_agent, received_at) VALUES ($1, gen_random_uuid(), '198.51.100.4', 'ua', now() - interval '366 days') RETURNING id`,
    [u3],
  );
  const bNew = await one(
    mig,
    `INSERT INTO sync_batches (user_id, device_id, ip, user_agent, received_at) VALUES ($1, gen_random_uuid(), '198.51.100.5', 'ua', now() - interval '1 day') RETURNING id`,
    [u3],
  );
  // reset de u1 desfeito ha 31 dias (orfao deve ir embora); reset de u2 (31 dias, nao desfeito) idem
  await mig.query(
    `UPDATE progress_resets SET reset_at = now() - interval '40 days', undone_at = now() - interval '31 days' WHERE id = $1`,
    [rs.reset_id],
  );
  const expiredAdminSession = await newSession(adminId, false);
  await mig.query(
    `UPDATE admin_sessions SET created_at = now() - interval '40 days', absolute_expires_at = now() - interval '31 days' WHERE id = $1`,
    [expiredAdminSession],
  );
  const purgeReq = req();
  const pg1 = await boCall('bo_purge_expired_logs', [purgeReq]);
  check('purga: ok', pg1.ok === true, JSON.stringify(pg1));
  check(
    'purga: evento de auth > 90 dias apagado, recente mantido',
    (await num(
      mig,
      `SELECT count(*) AS n FROM user_auth_events WHERE user_id = $1 AND user_agent = 'ua-old'`,
      [u3],
    )) === 0 &&
      (await num(
        mig,
        `SELECT count(*) AS n FROM user_auth_events WHERE user_id = $1 AND user_agent = 'ua-new'`,
        [u3],
      )) === 1,
  );
  const sb = (
    await mig.query(
      'SELECT id, ip, user_agent FROM sync_batches WHERE id = ANY($1::bigint[]) ORDER BY id',
      [[bOld91.id, bOld366.id, bNew.id]],
    )
  ).rows;
  check(
    'purga: sync_batches 91 dias anonimizado (ip/ua nulos, linha mantida)',
    sb.some((r) => String(r.id) === String(bOld91.id) && r.ip === null && r.user_agent === null),
  );
  check(
    'purga: sync_batches > 365 dias apagado',
    !sb.some((r) => String(r.id) === String(bOld366.id)),
  );
  check(
    'purga: sync_batches recente intacto',
    sb.some((r) => String(r.id) === String(bNew.id) && r.ip !== null),
  );
  check(
    'purga: arquivo do reset nao desfeito (31 dias) apagado e purged_at marcado',
    (await num(mig, 'SELECT count(*) AS n FROM progress_events_archive WHERE reset_id = $1', [
      rs2.reset_id,
    ])) === 0 &&
      (
        await one(mig, 'SELECT purged_at IS NOT NULL AS ok FROM progress_resets WHERE id = $1', [
          rs2.reset_id,
        ])
      ).ok,
  );
  check(
    'purga: orfaos do reset desfeito ha 31 dias apagados',
    (await num(mig, 'SELECT count(*) AS n FROM progress_events_archive WHERE reset_id = $1', [
      rs.reset_id,
    ])) === 0 &&
      (
        await one(mig, 'SELECT purged_at IS NOT NULL AS ok FROM progress_resets WHERE id = $1', [
          rs.reset_id,
        ])
      ).ok,
  );
  check(
    'purga: sessao de admin vencida ha > 30 dias apagada',
    (await num(mig, 'SELECT count(*) AS n FROM admin_sessions WHERE id = $1', [
      expiredAdminSession,
    ])) === 0,
  );
  const pa = (
    await auditRows(`action = 'system.purge_expired_logs' AND request_id = $1`, [purgeReq])
  ).at(-1);
  check(
    'purga: auditoria system.purge_expired_logs com contagens',
    pa && pa.admin_id === null && pa.details.auth_events_deleted >= 1,
    JSON.stringify(pa),
  );
  check(
    'desfazer reset purgado: RESET_PURGED',
    (await boCall('bo_undo_progress_reset', [adminId, sidOk, rs2.reset_id, REASON, req(), IP, UA]))
      .code === 'RESET_PURGED',
  );
  check(
    'app apos purga: sync_get_reset_state de reset purgado e nao desfeito mantem o corte',
    (await app.query('SELECT * FROM cifrai.sync_get_reset_state($1)', [u2])).rows[0]
      .reset_cutoff !== null,
  );

  // =====================================================================================================================
  // 6. Exclusao de conta
  // =====================================================================================================================
  const u4 = await mkUser('u4');
  created.users.push(u4);
  await mkProgress(u4, 2, 70);
  await mkSession(u4);
  await mig.query(
    `INSERT INTO user_auth_events (user_id, event_type, ip, user_agent) VALUES ($1, 'login_ok', '192.0.2.10', 'ua-u4')`,
    [u4],
  );
  const sb4 = await one(
    mig,
    `INSERT INTO sync_batches (user_id, device_id, ip, user_agent) VALUES ($1, gen_random_uuid(), '192.0.2.11', 'ua-u4') RETURNING id`,
    [u4],
  );
  await mig.query(`INSERT INTO guest_claims (guest_id, user_id) VALUES (gen_random_uuid(), $1)`, [
    u4,
  ]);
  const rd = await boCall('bo_record_read', [adminId, sidNoStep, u4, 'user_detail', req(), IP, UA]);
  check(
    'bo_record_read: sessao valida sem step-up basta; grava auditoria com o escopo',
    rd.ok === true &&
      (await auditRows(`action = 'admin.read' AND target_user_id = $1`, [u4])).some(
        (r) => r.details.scope === 'user_detail',
      ),
  );
  check(
    'bo_record_read: escopo invalido recusado',
    (await boCall('bo_record_read', [adminId, sidNoStep, u4, 'password_hash', req(), IP, UA]))
      .code === 'SCOPE_INVALID',
  );

  const sc = await act(
    'bo_schedule_deletion',
    adminId,
    sidOk,
    u4,
    'chamado 123: pedido do titular fulano',
  );
  const u4row = await one(
    mig,
    'SELECT disabled_at, deletion_scheduled_for, deletion_requested_at, deletion_source FROM users WHERE id = $1',
    [u4],
  );
  const days = (new Date(u4row.deletion_scheduled_for) - Date.now()) / 86400e3;
  check(
    'agendar: janela de 7 dias, conta desativada, origem admin, sessoes revogadas',
    sc.ok === true &&
      days > 6.9 &&
      days <= 7.01 &&
      u4row.disabled_at &&
      u4row.deletion_source === 'admin' &&
      u4row.deletion_requested_at &&
      (await activeSessions(u4)) === 0,
    JSON.stringify({ sc, u4row }),
  );
  check(
    'agendar de novo: ALREADY_SCHEDULED',
    (await act('bo_schedule_deletion', adminId, sidOk, u4)).code === 'ALREADY_SCHEDULED',
  );
  check(
    'reativar conta em janela de exclusao: PENDING_DELETION (use cancelar)',
    (await act('bo_enable_user', adminId, sidOk, u4)).code === 'PENDING_DELETION',
  );
  const HMKEY = Buffer.from('segredo-de-teste-rotacionavel');
  const hm = (id) => createHmac('sha256', HMKEY).update(id).digest();
  const nd = await boCall('bo_execute_deletion', [u4, 1, HMKEY, req()]);
  check(
    'executar antes do prazo: NOT_DUE (auditado, nada apagado)',
    nd.code === 'NOT_DUE' &&
      (await num(mig, 'SELECT count(*) AS n FROM users WHERE id = $1', [u4])) === 1,
    JSON.stringify(nd),
  );
  await expectErr(
    sched,
    'executar com chave de HMAC curta (<16 bytes): CA301',
    'SELECT cifrai.bo_execute_deletion($1, 1::smallint, $2, $3)',
    [u4, Buffer.alloc(15), req()],
    'CA301',
  );
  check(
    'cancelar exclusao: reativa a conta e limpa o agendamento',
    (await act('bo_cancel_deletion', adminId, sidOk, u4)).ok === true &&
      (
        await one(
          mig,
          'SELECT disabled_at IS NULL AND deletion_scheduled_for IS NULL AND deletion_source IS NULL AND deletion_requested_at IS NULL AS ok FROM users WHERE id = $1',
          [u4],
        )
      ).ok,
  );
  check(
    'cancelar sem agendamento: NOT_SCHEDULED',
    (await act('bo_cancel_deletion', adminId, sidOk, u4)).code === 'NOT_SCHEDULED',
  );
  const sc2 = await act(
    'bo_schedule_deletion',
    adminId,
    sidOk,
    u4,
    'chamado 124: excluir agora, titular pediu sem janela',
    [true],
  );
  check(
    'agendar imediata: scheduled_for <= agora',
    sc2.ok === true && new Date(sc2.scheduled_for) <= new Date(),
    JSON.stringify(sc2),
  );
  const authEv4 = (
    await mig.query('SELECT id FROM user_auth_events WHERE user_id = $1', [u4])
  ).rows.map((r) => r.id);
  const ex = await boCall('bo_execute_deletion', [u4, 1, HMKEY, req()]);
  check(
    'executar: ok com contagens',
    ex.ok === true &&
      ex.progress_events === 2 &&
      ex.auth_events_anonymized >= 3 &&
      ex.sync_batches_anonymized === 1 &&
      ex.audit_rows_expunged >= 4,
    JSON.stringify(ex),
  );
  check(
    'executar: usuario e cascata sumiram',
    (await num(
      mig,
      `SELECT (SELECT count(*) FROM users WHERE id = $1) + (SELECT count(*) FROM progress_events WHERE user_id = $1) + (SELECT count(*) FROM sessions WHERE user_id = $1) + (SELECT count(*) FROM user_progress_state WHERE user_id = $1) + (SELECT count(*) FROM guest_claims WHERE user_id = $1) AS n`,
      [u4],
    )) === 0,
  );
  const ae = (
    await mig.query(
      'SELECT user_id, ip, user_agent FROM user_auth_events WHERE id = ANY($1::bigint[])',
      [authEv4],
    )
  ).rows;
  check(
    'executar: eventos de auth anonimizados (user_id, ip e ua nulos; linha mantida)',
    ae.length === authEv4.length &&
      ae.every((r) => r.user_id === null && r.ip === null && r.user_agent === null),
  );
  const sbr = await one(mig, 'SELECT user_id, ip, user_agent FROM sync_batches WHERE id = $1', [
    sb4.id,
  ]);
  check(
    'executar: sync_batches anonimizado',
    sbr && sbr.user_id === null && sbr.ip === null && sbr.user_agent === null,
  );
  const led = await one(
    mig,
    'SELECT user_hmac, hmac_key_version, source, requested_at, scheduled_for FROM deletion_ledger WHERE user_hmac = $1',
    [hm(u4)],
  );
  check(
    'ledger: HMAC do user_id (32 bytes), versao da chave, origem admin; nunca o UUID',
    led &&
      Buffer.compare(led.user_hmac, hm(u4)) === 0 &&
      led.hmac_key_version === 1 &&
      led.source === 'admin',
  );
  const ledCols = (
    await mig.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'deletion_ledger' AND table_schema = 'cifrai'`,
    )
  ).rows.map((r) => r.column_name);
  check(
    'ledger: nenhuma coluna uuid/e-mail',
    !ledCols.some((c) => /uuid|user_id|email/.test(c)),
    ledCols.join(','),
  );
  const exp4 = await auditRows(`target_user_id = $1 AND action LIKE 'admin.%'`, [u4]);
  check(
    'auditoria do alvo expurgada: reason nulo, details {}, expunged_at preenchido; acao e alvo (uuid) mantidos',
    exp4.length >= 4 &&
      exp4.every(
        (r) => r.reason === null && Object.keys(r.details).length === 0 && r.expunged_at !== null,
      ),
    JSON.stringify(exp4.slice(0, 2)),
  );
  const exRow = (
    await auditRows(
      `action = 'system.execute_deletion' AND target_user_id = $1 AND result = 'ok'`,
      [u4],
    )
  )[0];
  check(
    'auditoria da exclusao: so contagens, sem dado pessoal',
    exRow &&
      exRow.details.progress_events === 2 &&
      exRow.details.source === 'admin' &&
      !JSON.stringify(exRow).includes('@'),
  );
  check(
    'executar de novo: USER_NOT_FOUND (idempotente)',
    (await boCall('bo_execute_deletion', [u4, 1, HMKEY, req()])).code === 'USER_NOT_FOUND',
  );
  check(
    'ledger e unico por HMAC (sem duplicata)',
    (await num(mig, 'SELECT count(*) AS n FROM deletion_ledger WHERE user_hmac = $1', [hm(u4)])) ===
      1,
  );

  // Expurgo so por funcao DEFINER chamada por outro papel: o dono nao consegue sozinho
  const keep = await one(
    mig,
    `SELECT id FROM admin_audit_log WHERE action = 'admin.login' ORDER BY chain_seq LIMIT 1`,
  );
  await expectErr(
    mig,
    'mig: UPDATE no formato de expurgo, direto, barrado (CA001)',
    `UPDATE admin_audit_log SET reason = NULL, details = '{}', pii_salt = NULL, expunged_at = now() WHERE id = $1`,
    [keep.id],
    'CA001',
  );
  await expectErr(
    mig,
    'mig: UPDATE de outra coluna barrado (CA001)',
    `UPDATE admin_audit_log SET action = 'x' WHERE id = $1`,
    [keep.id],
    'CA001',
  );
  await expectErr(
    mig,
    'mig: DELETE barrado (CA001)',
    'DELETE FROM admin_audit_log WHERE id = $1',
    [keep.id],
    'CA001',
  );
  await expectErr(mig, 'mig: TRUNCATE barrado (CA001)', 'TRUNCATE admin_audit_log', [], 'CA001');
  await expectErr(
    bo,
    'backoffice: UPDATE direto na auditoria negado (42501)',
    'UPDATE cifrai.admin_audit_log SET reason = NULL',
    [],
    '42501',
  );
  await expectErr(
    app,
    'app: DELETE direto na auditoria negado (42501)',
    'DELETE FROM cifrai.admin_audit_log',
    [],
    '42501',
  );

  // =====================================================================================================================
  // 7. Atomicidade: erro forcado no meio nao deixa acao sem auditoria nem auditoria sem acao
  // =====================================================================================================================
  const u6 = await mkUser('u6');
  created.users.push(u6);
  await mkProgress(u6, 3, 90);
  await mkSession(u6);
  const snapshot = async () => ({
    events: await num(mig, 'SELECT count(*) AS n FROM progress_events WHERE user_id = $1', [u6]),
    archive: await num(
      mig,
      'SELECT count(*) AS n FROM progress_events_archive WHERE user_id = $1',
      [u6],
    ),
    resets: await num(mig, 'SELECT count(*) AS n FROM progress_resets WHERE user_id = $1', [u6]),
    active: await activeSessions(u6),
    lessons: await num(mig, 'SELECT count(*) AS n FROM lesson_progress WHERE user_id = $1', [u6]),
    disabled: (await one(mig, 'SELECT disabled_at IS NOT NULL AS d FROM users WHERE id = $1', [u6]))
      .d,
    authEv: await num(mig, 'SELECT count(*) AS n FROM user_auth_events WHERE user_id = $1', [u6]),
    audit: await num(mig, 'SELECT count(*) AS n FROM admin_audit_log WHERE target_user_id = $1', [
      u6,
    ]),
  });
  await mig.query(`UPDATE admin_sessions SET stepup_at = now() WHERE id = $1`, [sidOk]);
  const snap0 = await snapshot();
  const withTrigger = async (ddlUp, ddlDown, fn) => {
    await mig.query(ddlUp);
    sqlTriggers.push(ddlDown);
    try {
      await fn();
    } finally {
      await mig.query(ddlDown);
      sqlTriggers.pop();
    }
  };
  const inTx = async (sql, args) => {
    await bo.query('BEGIN');
    const e = await errOf(bo, sql, args);
    await bo.query('ROLLBACK');
    return e;
  };
  const callSql = (fn, n) =>
    `SELECT cifrai.${fn}(${Array.from({ length: n }, (_, i) => `$${i + 1}`).join(', ')})`;
  const ARGS = (reason) => [adminId, sidOk, u6, reason, req(), IP, UA];

  // (a) a falha acontece NA AUDITORIA (depois da acao): a acao inteira precisa voltar
  await mig.query(
    `CREATE FUNCTION cifrai.zz_test_fail_audit() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$ BEGIN IF NEW.reason LIKE 'FORCE-FAIL%' THEN RAISE EXCEPTION 'falha forcada na auditoria' USING ERRCODE = 'CA999'; END IF; RETURN NEW; END $$`,
  );
  await mig.query('REVOKE ALL ON FUNCTION cifrai.zz_test_fail_audit() FROM PUBLIC');
  await withTrigger(
    'CREATE TRIGGER trg_zz_fail_audit BEFORE INSERT ON cifrai.admin_audit_log FOR EACH ROW EXECUTE FUNCTION cifrai.zz_test_fail_audit()',
    'DROP TRIGGER IF EXISTS trg_zz_fail_audit ON cifrai.admin_audit_log',
    async () => {
      for (const [fn, label] of [
        ['bo_revoke_sessions', 'revogar sessoes'],
        ['bo_disable_user', 'desativar'],
        ['bo_reset_progress', 'limpar progresso'],
        ['bo_schedule_deletion', 'agendar exclusao'],
      ]) {
        const e = await inTx(callSql(fn, 7), ARGS('FORCE-FAIL motivo de teste ok'));
        check(
          `falha na auditoria (${label}): a funcao propaga o erro`,
          e?.code === 'CA999',
          e?.message,
        );
      }
      const s = await snapshot();
      check(
        'falha na auditoria: NENHUMA acao persistiu (eventos, arquivo, resets, sessoes, desativacao, auth events)',
        JSON.stringify(s) === JSON.stringify(snap0),
        JSON.stringify({ snap0, s }),
      );
    },
  );
  await mig.query('DROP FUNCTION cifrai.zz_test_fail_audit()');

  // (b) a falha acontece NA ACAO (antes da auditoria): nenhuma auditoria 'ok' pode existir
  await mig.query(
    `CREATE FUNCTION cifrai.zz_test_fail_action() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$ BEGIN RAISE EXCEPTION 'falha forcada na acao' USING ERRCODE = 'CA998'; END $$`,
  );
  await mig.query('REVOKE ALL ON FUNCTION cifrai.zz_test_fail_action() FROM PUBLIC');
  await withTrigger(
    'CREATE TRIGGER trg_zz_fail_lessons BEFORE DELETE ON cifrai.lesson_progress FOR EACH ROW EXECUTE FUNCTION cifrai.zz_test_fail_action()',
    'DROP TRIGGER IF EXISTS trg_zz_fail_lessons ON cifrai.lesson_progress',
    async () => {
      const e = await inTx(callSql('bo_reset_progress', 7), ARGS(REASON));
      check(
        'falha no meio do reset (apos mover eventos): erro propagado',
        e?.code === 'CA998',
        e?.message,
      );
      const s = await snapshot();
      check(
        'falha no meio do reset: eventos de volta, nada arquivado, sem progress_resets, sem auditoria',
        JSON.stringify(s) === JSON.stringify(snap0),
        JSON.stringify({ snap0, s }),
      );
    },
  );
  await withTrigger(
    'CREATE TRIGGER trg_zz_fail_sessions BEFORE UPDATE ON cifrai.sessions FOR EACH ROW EXECUTE FUNCTION cifrai.zz_test_fail_action()',
    'DROP TRIGGER IF EXISTS trg_zz_fail_sessions ON cifrai.sessions',
    async () => {
      const e = await inTx(callSql('bo_disable_user', 7), ARGS(REASON));
      check(
        'falha na revogacao de sessoes durante desativar: erro propagado',
        e?.code === 'CA998',
        e?.message,
      );
      const s = await snapshot();
      check(
        'falha durante desativar: usuario continua ativo e sem auditoria',
        JSON.stringify(s) === JSON.stringify(snap0),
        JSON.stringify({ snap0, s }),
      );
    },
  );
  await mig.query('DROP FUNCTION cifrai.zz_test_fail_action()');
  const s9 = await snapshot();
  check(
    'apos remover os gatilhos de teste, as acoes funcionam normalmente',
    (await act('bo_revoke_sessions', adminId, sidOk, u6)).ok === true &&
      (await snapshot()).audit === s9.audit + 1,
  );
  check(
    'nenhuma funcao/gatilho de teste ficou para tras',
    (await num(mig, `SELECT count(*) AS n FROM pg_proc WHERE proname LIKE 'zz\\_test\\_%'`)) ===
      0 && (await scan(mig)).length === 0,
  );

  // =====================================================================================================================
  // 7b. V021: papel so-CLI (A2), reaplicacao amarrada ao user_id (M1), cancelar exclusao sem reativar conta desativada (B1)
  // =====================================================================================================================
  // HMAC em SQL = HMAC do Node (chaves curtas, no limite do bloco, maiores que o bloco, vetor RFC 4231 caso 2).
  for (const [label, key, msg] of [
    ['16 bytes', Buffer.alloc(16, 7), 'a1b2'],
    ['32 bytes', Buffer.alloc(32, 9), randomUUID()],
    ['64 bytes', Buffer.alloc(64, 0xff), randomUUID()],
    ['65 bytes', Buffer.alloc(65, 3), randomUUID()],
    ['100 bytes', Buffer.alloc(100, 0xa5), 'x'.repeat(200)],
    ['RFC 4231 #2', Buffer.from('Jefe'), 'what do ya want for nothing?'],
  ]) {
    const got = (
      await one(mig, 'SELECT cifrai.int_hmac_sha256($1::bytea, convert_to($2, $3)) AS h', [
        key,
        msg,
        'UTF8',
      ])
    ).h;
    check(
      `int_hmac_sha256 == HMAC-SHA256 do Node (${label})`,
      Buffer.compare(got, createHmac('sha256', key).update(msg).digest()) === 0,
    );
  }
  check(
    'int_hmac_sha256: vetor RFC 4231 #2 (5bdcc146...)',
    (
      await one(
        mig,
        `SELECT encode(cifrai.int_hmac_sha256('Jefe'::bytea, 'what do ya want for nothing?'::bytea), 'hex') AS h`,
      )
    ).h === '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
  );

  {
    for (const [fn, args] of [
      ['bo_account_create', ['x@example.invalid', 'h', 'r']],
      ['bo_account_activate', [randomUUID(), Buffer.from('e'), [], 'r']],
      ['bo_admin_reset_totp', [randomUUID(), Buffer.from('e'), ['h'], 'r']],
      ['bo_deletion_ledger_match', [1, [Buffer.alloc(32)]]],
      ['bo_reapply_deletion', [randomUUID(), Buffer.alloc(32), 1, 'r']],
      ['bo_audit_verify', ['r']],
      ['bo_execute_deletion', [randomUUID(), 1, Buffer.alloc(32), 'r']],
      ['bo_purge_expired_logs', ['r']],
      ['bo_list_due_deletions', [10]],
    ]) {
      const ph = args.map((_, i) => `$${i + 1}`).join(', ');
      await expectErr(
        bo,
        `backoffice (API) sem EXECUTE em ${fn}`,
        `SELECT cifrai.${fn}(${ph})`,
        args,
        '42501',
      );
    }
    for (const [fn, args] of [
      ['bo_execute_deletion', [randomUUID(), 1, Buffer.alloc(32), 'r']],
      ['bo_purge_expired_logs', ['r']],
      ['bo_list_due_deletions', [10]],
      ['bo_login_lookup', ['a@b.c']],
    ]) {
      const ph = args.map((_, i) => `$${i + 1}`).join(', ');
      await expectErr(
        ops,
        `ops (CLI) sem EXECUTE em ${fn}`,
        `SELECT cifrai.${fn}(${ph})`,
        args,
        '42501',
      );
    }
    await expectErr(
      ops,
      'ops sem SELECT nas views de PII',
      'SELECT id FROM cifrai.admin_v_users LIMIT 1',
      [],
      '42501',
    );
    await expectErr(
      ops,
      'ops sem SELECT em admin_accounts',
      'SELECT password_hash FROM cifrai.admin_accounts',
      [],
      '42501',
    );
    await expectErr(
      ops,
      'ops sem SELECT em deletion_ledger',
      'SELECT user_hmac FROM cifrai.deletion_ledger',
      [],
      '42501',
    );
    await expectErr(
      ops,
      'ops sem DML em users',
      "UPDATE cifrai.users SET display_name = 'x'",
      [],
      '42501',
    );
    await expectErr(ops, 'ops sem DDL', 'CREATE TABLE cifrai.zz_ops_ddl (a int)', [], '42501');
  }
  check(
    'ops: bo_audit_verify roda e a cadeia esta integra',
    (await boCall('bo_audit_verify', [req()])).ok === true,
  );

  // M1
  const KEY = Buffer.alloc(32, 0x5a);
  const hmacOf = (id, key = KEY) => createHmac('sha256', key).update(id.toLowerCase()).digest();
  const rA = await mkUser('reapply-a');
  const rB = await mkUser('reapply-b');
  created.users.push(rA, rB);
  await mkProgress(rA, 2, 50);
  await mig.query(
    `INSERT INTO deletion_ledger (user_hmac, hmac_key_version, requested_at, scheduled_for, source) VALUES ($1, 3, now(), now(), 'self')
     ON CONFLICT DO NOTHING`,
    [hmacOf(rA)],
  );
  const m1 = (
    await ops.query(
      'SELECT m FROM cifrai.bo_deletion_ledger_match($1::smallint, $2::bytea[]) AS m',
      [3, [hmacOf(rA), hmacOf(rB)]],
    )
  ).rows.map((r) => r.m);
  check(
    'ledger_match devolve so o HMAC presente',
    m1.length === 1 && Buffer.compare(m1[0], hmacOf(rA)) === 0,
  );
  await expectErr(
    ops,
    'reapply com chave curta: CA301',
    'SELECT cifrai.bo_reapply_deletion($1, $2, 1::smallint, $3)',
    [rA, Buffer.alloc(8), req()],
    'CA301',
  );
  const denyWhere = `action = 'system.reapply_deletion' AND result = 'denied' AND target_user_id = $1`;
  const denyBefore = (await auditRows(denyWhere, [rB])).length;
  const rBad = await boCall('bo_reapply_deletion', [rB, KEY, 3, req()]);
  check(
    'M1: HMAC valido de OUTRO usuario no ledger nao apaga a conta B (NOT_IN_LEDGER)',
    rBad.code === 'NOT_IN_LEDGER' &&
      (await num(mig, 'SELECT count(*) AS n FROM users WHERE id = $1', [rB])) === 1,
    JSON.stringify(rBad),
  );
  const denyAudit = await auditRows(denyWhere, [rB]);
  check(
    'M1: a recusa foi auditada (denied, alvo B, code NOT_IN_LEDGER)',
    denyAudit.length === denyBefore + 1 && denyAudit.at(-1).details.code === 'NOT_IN_LEDGER',
    JSON.stringify(denyAudit.at(-1)),
  );
  const rWrongKey = await boCall('bo_reapply_deletion', [rA, Buffer.alloc(32, 0x11), 3, req()]);
  check(
    'M1: chave errada para a conta A tambem e recusada (A intacta)',
    rWrongKey.code === 'NOT_IN_LEDGER' &&
      (await num(mig, 'SELECT count(*) AS n FROM users WHERE id = $1', [rA])) === 1,
  );
  const rWrongVer = await boCall('bo_reapply_deletion', [rA, KEY, 2, req()]);
  check('M1: versao de chave sem ledger e recusada', rWrongVer.code === 'NOT_IN_LEDGER');
  const rOk = await boCall('bo_reapply_deletion', [rA, KEY, 3, req()]);
  check(
    'M1: par casado (A + chave) reaplica a exclusao: A removida, B intacta',
    rOk.ok === true &&
      (await num(mig, 'SELECT count(*) AS n FROM users WHERE id = $1', [rA])) === 0 &&
      (await num(mig, 'SELECT count(*) AS n FROM users WHERE id = $1', [rB])) === 1,
    JSON.stringify(rOk),
  );
  check(
    'M1: reapply ok auditada (system.reapply_deletion, ok)',
    (
      await auditRows(
        `action = 'system.reapply_deletion' AND result = 'ok' AND target_user_id = $1`,
        [rA],
      )
    ).length >= 1,
  );
  const rGone = await boCall('bo_reapply_deletion', [rA, KEY, 3, req()]);
  check('M1: reapply de conta ja removida: USER_NOT_FOUND', rGone.code === 'USER_NOT_FOUND');

  // V024: impressao da chave registrada na 1a execucao real (v3 = KEY); chave diferente na mesma versao: key_mismatch
  const fps = async (v) =>
    (
      await mig.query(
        'SELECT fingerprint FROM deletion_hmac_key_fingerprints WHERE key_version = $1',
        [v],
      )
    ).rows;
  check(
    'V024: execucao real registrou 1 impressao (32 bytes) para a versao 3',
    (await fps(3)).length === 1 && (await fps(3))[0].fingerprint.length === 32,
  );
  check(
    'V024: a impressao nao e a chave nem sha256(chave)',
    Buffer.compare((await fps(3))[0].fingerprint, KEY) !== 0 &&
      Buffer.compare((await fps(3))[0].fingerprint, createHash('sha256').update(KEY).digest()) !==
        0,
  );
  const rK = await mkUser('reapply-k');
  created.users.push(rK);
  await mig.query(
    `INSERT INTO deletion_ledger (user_hmac, hmac_key_version, requested_at, scheduled_for, source) VALUES ($1, 3, now(), now(), 'self')
     ON CONFLICT DO NOTHING`,
    [hmacOf(rK, Buffer.alloc(32, 0x22))],
  );
  const kmR = await boCall('bo_reapply_deletion', [rK, Buffer.alloc(32, 0x22), 3, req()]);
  check(
    'V024: reapply com chave de impressao diferente na versao 3: key_mismatch (conta intacta, sem valores no retorno)',
    kmR.ok === false &&
      kmR.code === 'key_mismatch' &&
      Object.keys(kmR).length === 2 &&
      (await num(mig, 'SELECT count(*) AS n FROM users WHERE id = $1', [rK])) === 1,
    JSON.stringify(kmR),
  );
  check(
    'V024: key_mismatch do reapply auditado denied',
    (await auditRows(denyWhere, [rK])).at(-1)?.details.code === 'key_mismatch',
  );

  // N1/N2 (V022): papel cifrai_scheduler e HMAC do ledger calculado no banco.
  {
    const mk = async (n) => {
      const id = await mkUser(n);
      created.users.push(id);
      await mkProgress(id, 2, 10);
      return id;
    };
    const makeDue = (id, minutes = 1) =>
      mig.query(
        `UPDATE users SET disabled_at = now() - make_interval(mins => $2), deletion_requested_at = now() - make_interval(mins => $2 + 60),
                deletion_scheduled_for = now() - make_interval(mins => $2), deletion_source = 'self' WHERE id = $1`,
        [id, minutes],
      );
    const ledgerCount = async () => num(mig, 'SELECT count(*) AS n FROM deletion_ledger');
    const nodeHmac = (id, key) => createHmac('sha256', key).update(id.toLowerCase()).digest();

    // papel: atributos, matriz de EXECUTE e negativos
    const meta = await one(
      mig,
      `SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin, rolconfig FROM pg_roles WHERE rolname = 'cifrai_scheduler'`,
    );
    check(
      'scheduler: LOGIN, sem superuser/createrole/createdb/replication/bypassrls',
      meta.rolcanlogin &&
        !meta.rolsuper &&
        !meta.rolcreaterole &&
        !meta.rolcreatedb &&
        !meta.rolreplication &&
        !meta.rolbypassrls,
      JSON.stringify(meta),
    );
    const fpr = async (role, oid) =>
      (await one(mig, `SELECT has_function_privilege($1, $2::oid, 'EXECUTE') AS p`, [role, oid])).p;
    const bos = (
      await mig.query(
        `SELECT p.oid, p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'cifrai' AND (p.proname LIKE 'bo\\_%' OR p.proname LIKE 'int\\_%' OR p.proname LIKE 'sync\\_%')`,
      )
    ).rows;
    let matrixOk = true;
    const bad = [];
    for (const f of bos) {
      const isSched = SCHED_FNS.includes(f.proname);
      const isOps = OPS_FNS.includes(f.proname);
      const exp = {
        cifrai_scheduler: isSched,
        cifrai_backoffice_ops: isOps,
        cifrai_backoffice: f.proname.startsWith('bo_') && !isSched && !isOps,
        cifrai_app: f.proname.startsWith('sync_'),
        public: false,
      };
      for (const [role, want] of Object.entries(exp)) {
        const got = await fpr(role, f.oid);
        if (got !== want) {
          matrixOk = false;
          bad.push(`${f.proname}:${role}=${got}`);
        }
      }
    }
    check(
      'matriz EXECUTE (scheduler/ops/backoffice/app/public) por funcao bo_/int_/sync_',
      matrixOk,
      bad.join(' '),
    );
    check(
      'scheduler executa exatamente 3 funcoes do schema (as do agendador)',
      (await num(
        mig,
        `SELECT count(*) AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'cifrai' AND has_function_privilege('cifrai_scheduler', p.oid, 'EXECUTE')
              AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = 'cifrai_mig')`,
      )) === 3,
    );
    await sched.query('BEGIN');
    for (const [name, sql] of [
      ['SELECT users', 'SELECT id FROM users LIMIT 1'],
      ['SELECT admin_v_users', 'SELECT id FROM admin_v_users LIMIT 1'],
      ['SELECT deletion_ledger', 'SELECT 1 FROM deletion_ledger LIMIT 1'],
      [
        'INSERT deletion_ledger',
        `INSERT INTO deletion_ledger (user_hmac, hmac_key_version, requested_at, scheduled_for, source) VALUES (decode(repeat('ab', 32), 'hex'), 1, now(), now(), 'self')`,
      ],
      ['DELETE users', 'DELETE FROM users WHERE false'],
      ['UPDATE admin_audit_log', 'UPDATE admin_audit_log SET reason = NULL WHERE false'],
      ['DDL', 'CREATE TABLE cifrai.zz_sched_ddl (a int)'],
      ['lo_create', 'SELECT lo_create(0)'],
      ['bo_login_lookup', `SELECT cifrai.bo_login_lookup('a@b.c')`],
      [
        'bo_session_create',
        `SELECT cifrai.bo_session_create(gen_random_uuid(), gen_random_uuid(), '\\x00'::bytea, 'r', '1.2.3.4'::inet, 'ua')`,
      ],
      [
        'bo_reapply_deletion',
        `SELECT cifrai.bo_reapply_deletion(gen_random_uuid(), '\\x00'::bytea, 1::smallint, 'r')`,
      ],
      ['int_hmac_sha256', `SELECT cifrai.int_hmac_sha256('\\x00'::bytea, '\\x00'::bytea)`],
    ]) {
      // cada tentativa isolada: apos um erro a transacao fica abortada
      await sched.query('SAVEPOINT s');
      await expectErr(sched, `scheduler: ${name} negado (42501)`, sql, [], '42501');
      await sched.query('ROLLBACK TO SAVEPOINT s');
    }
    await sched.query('ROLLBACK');
    check(
      'scheduler: config de sessao (search_path=cifrai, UTC)',
      (meta.rolconfig ?? []).some((c) => c === 'search_path=cifrai') &&
        (meta.rolconfig ?? []).some((c) => /^TimeZone=UTC$/i.test(c)),
      JSON.stringify(meta.rolconfig),
    );

    // bo_list_due_deletions
    const dueA = await mk('n2-due-a');
    const future = await mk('n2-future');
    await makeDue(dueA, 5);
    await mig.query(
      `UPDATE users SET deletion_requested_at = now(), deletion_scheduled_for = now() + interval '3 days', deletion_source = 'self', disabled_at = now() WHERE id = $1`,
      [future],
    );
    const listed = (
      await sched.query('SELECT cifrai.bo_list_due_deletions($1::integer) AS ids', [500])
    ).rows[0].ids;
    check(
      'list_due: inclui a vencida e exclui a futura',
      listed.includes(dueA) && !listed.includes(future),
      JSON.stringify(listed),
    );
    await expectErr(
      sched,
      'list_due: limite 0 recusado (CA301)',
      'SELECT cifrai.bo_list_due_deletions($1::integer)',
      [0],
      'CA301',
    );
    await expectErr(
      sched,
      'list_due: limite 501 recusado (CA301)',
      'SELECT cifrai.bo_list_due_deletions($1::integer)',
      [501],
      'CA301',
    );

    // N2: assinatura antiga nao resolve; chamador nao tem como passar HMAC; chave curta recusada sem tocar o ledger
    const led0 = await ledgerCount();
    await expectErr(
      sched,
      'N2: assinatura antiga (uuid, hmac bytea, smallint, text) nao existe (42883)',
      'SELECT cifrai.bo_execute_deletion($1::uuid, $2::bytea, $3::smallint, $4::text)',
      [dueA, nodeHmac(dueA, Buffer.alloc(32, 1)), 1, req()],
      '42883',
    );
    for (const k of [Buffer.alloc(15, 7), Buffer.alloc(0)]) {
      await expectErr(
        sched,
        `N2: chave de ${k.length} bytes: CA301`,
        'SELECT cifrai.bo_execute_deletion($1::uuid, 1::smallint, $2::bytea, $3)',
        [dueA, k, req()],
        'CA301',
      );
    }
    await expectErr(
      sched,
      'N2: versao 0: CA301',
      'SELECT cifrai.bo_execute_deletion($1::uuid, 0::smallint, $2::bytea, $3)',
      [dueA, Buffer.alloc(32, 9), req()],
      'CA301',
    );
    check(
      'N2: recusas nao mexem no ledger nem na conta',
      (await ledgerCount()) === led0 &&
        (await num(mig, 'SELECT count(*) AS n FROM users WHERE id = $1', [dueA])) === 1,
    );

    // N2: o ledger so recebe HMAC(chave, lower(user_id)) calculado no banco (igual ao createHmac do Node)
    const nKey = randomUUID() + randomUUID(); // 72 bytes (> 64: chave vira sha256)
    const KEYV = Buffer.from(nKey);
    const ex = await boCall('bo_execute_deletion', [dueA, 7, KEYV, req()]);
    const lrow = (
      await mig.query(
        'SELECT user_hmac, hmac_key_version, source FROM deletion_ledger WHERE hmac_key_version = 7',
      )
    ).rows;
    check('N2: exclusao vencida executa (ok)', ex.ok === true, JSON.stringify(ex));
    check(
      'N2: ledger recebeu exatamente 1 linha, versao 7, HMAC == createHmac(chave, uuid) do Node, source preservado',
      lrow.length === 1 &&
        Buffer.compare(lrow[0].user_hmac, nodeHmac(dueA, KEYV)) === 0 &&
        lrow[0].source === 'self',
      JSON.stringify(lrow),
    );
    check(
      'N2: conta apagada e auditoria da execucao com hmac_key_version',
      (await num(mig, 'SELECT count(*) AS n FROM users WHERE id = $1', [dueA])) === 0 &&
        (
          await auditRows(
            `action = 'system.execute_deletion' AND result = 'ok' AND target_user_id = $1`,
            [dueA],
          )
        ).at(-1)?.details?.hmac_key_version === 7,
    );
    check(
      'N2: de novo e idempotente (USER_NOT_FOUND) e nao duplica o ledger',
      (await boCall('bo_execute_deletion', [dueA, 7, KEYV, req()])).code === 'USER_NOT_FOUND' &&
        (await num(mig, 'SELECT count(*) AS n FROM deletion_ledger WHERE hmac_key_version = 7')) ===
          1,
    );
    // varias chaves/tamanhos contra o Node
    for (const len of [16, 32, 64, 65, 100]) {
      const id = await mk(`n2-len-${len}`);
      await makeDue(id);
      const key = Buffer.alloc(len, len);
      await mig.query('DELETE FROM deletion_hmac_key_fingerprints WHERE key_version = 8'); // a versao 8 reusa varias chaves so neste teste
      const r = await boCall('bo_execute_deletion', [id, 8, key, req()]);
      const row = (
        await mig.query(
          'SELECT user_hmac FROM deletion_ledger WHERE hmac_key_version = 8 AND user_hmac = $1',
          [nodeHmac(id, key)],
        )
      ).rowCount;
      check(
        `N2: chave de ${len} bytes: ledger == Node`,
        r.ok === true && row === 1,
        JSON.stringify(r),
      );
    }
    // um HMAC alheio nunca entra: o ledger de versao 8 so tem os 5 HMAC corretos de contas existentes
    check(
      'N2: ledger v8 so tem os 5 HMAC corretos (nenhum valor arbitrario)',
      (await num(mig, 'SELECT count(*) AS n FROM deletion_ledger WHERE hmac_key_version = 8')) ===
        5,
    );
    // minuscula: o uuid e normalizado (HMAC do texto em minusculas)
    const idU = await mk('n2-upper');
    await makeDue(idU);
    await boCall('bo_execute_deletion', [idU.toUpperCase(), 9, KEYV, req()]);
    check(
      'N2: uuid em maiusculas gera o mesmo HMAC do minusculo',
      (await num(
        mig,
        'SELECT count(*) AS n FROM deletion_ledger WHERE hmac_key_version = 9 AND user_hmac = $1',
        [nodeHmac(idU, KEYV)],
      )) === 1,
    );
    // nao vencida: NOT_DUE, ledger intacto
    const l1 = await ledgerCount();
    const ndue = await boCall('bo_execute_deletion', [future, 7, KEYV, req()]);
    check(
      'N2: antes do prazo NOT_DUE sem ledger',
      ndue.code === 'NOT_DUE' && (await ledgerCount()) === l1,
      JSON.stringify(ndue),
    );
    // reapply (ops) continua coerente com a nova execucao: reaplica conta recriada com o mesmo id? (so o par casado)
    // V024: chave falsa para versao ja registrada (7 = KEYV): key_mismatch no scheduler; nada apagado, ledger intacto
    const idF = await mk('n2-fake-key');
    await makeDue(idF);
    const lF = await ledgerCount();
    const fake = await boCall('bo_execute_deletion', [idF, 7, Buffer.alloc(32, 0x33), req()]);
    check(
      'V024: chave falsa na versao registrada: key_mismatch, conta e ledger intactos, retorno sem valores',
      fake.ok === false &&
        fake.code === 'key_mismatch' &&
        Object.keys(fake).length === 2 &&
        (await ledgerCount()) === lF &&
        (await num(mig, 'SELECT count(*) AS n FROM users WHERE id = $1', [idF])) === 1,
      JSON.stringify(fake),
    );
    check(
      'V024: versao nova (10) ainda nao registrada: NOT_DUE nao registra impressao',
      (await boCall('bo_execute_deletion', [future, 10, Buffer.alloc(32, 0x44), req()])).code ===
        'NOT_DUE' &&
        (await num(
          mig,
          'SELECT count(*) AS n FROM deletion_hmac_key_fingerprints WHERE key_version = 10',
        )) === 0,
    );
    const okF = await boCall('bo_execute_deletion', [idF, 7, KEYV, req()]);
    check('V024: chave verdadeira continua executando (v7)', okF.ok === true, JSON.stringify(okF));
    // privilegios: nenhum papel de aplicacao/infra toca a tabela nem a auxiliar
    for (const [who, c] of [
      ['app', app],
      ['scheduler', sched],
      ['backoffice', bo],
      ['ops', ops],
    ]) {
      for (const op of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
        check(
          `V024: ${who} sem ${op} em deletion_hmac_key_fingerprints`,
          !(
            await one(c, 'SELECT has_table_privilege(current_user, $1, $2) AS p', [
              'cifrai.deletion_hmac_key_fingerprints',
              op,
            ])
          ).p,
        );
      }
      check(
        `V024: ${who} sem EXECUTE em int_deletion_key_check`,
        !(
          await one(c, 'SELECT has_function_privilege(current_user, $1, $2) AS p', [
            'cifrai.int_deletion_key_check(smallint,bytea,boolean)',
            'EXECUTE',
          ])
        ).p,
      );
    }
    await mig.query('DELETE FROM deletion_ledger WHERE hmac_key_version IN (7, 8, 9, 10)');
    await mig.query(
      'DELETE FROM deletion_hmac_key_fingerprints WHERE key_version IN (7, 8, 9, 10)',
    );
  }

  // B1: desativada por outro motivo, agendada e cancelada continua desativada; a ativa volta ativa.
  const bAbuse = await mkUser('b1-abuse');
  created.users.push(bAbuse);
  await mig.query(`UPDATE users SET disabled_at = now() - interval '2 days' WHERE id = $1`, [
    bAbuse,
  ]);
  check(
    'B1: agendar exclusao de conta ja desativada',
    (await act('bo_schedule_deletion', adminId, sidOk, bAbuse)).ok === true,
  );
  check(
    'B1: cancelar exclusao NAO reativa conta desativada por outro motivo',
    (await act('bo_cancel_deletion', adminId, sidOk, bAbuse)).ok === true &&
      (
        await one(
          mig,
          'SELECT disabled_at IS NOT NULL AND deletion_scheduled_for IS NULL AND deletion_requested_at IS NULL AND deletion_source IS NULL AS ok FROM users WHERE id = $1',
          [bAbuse],
        )
      ).ok,
  );
  const bPlain = await mkUser('b1-plain');
  created.users.push(bPlain);
  await act('bo_schedule_deletion', adminId, sidOk, bPlain);
  await act('bo_cancel_deletion', adminId, sidOk, bPlain);
  check(
    'B1: conta ativa agendada e cancelada volta ativa',
    (await one(mig, 'SELECT disabled_at IS NULL AS ok FROM users WHERE id = $1', [bPlain])).ok,
  );

  // =====================================================================================================================
  // 8. Cadeia de hash inteira (inclui linhas expurgadas) e ausencia de dado pessoal
  // =====================================================================================================================
  const chain = (
    await mig.query(
      'SELECT l.chain_seq, l.prev_hash, l.row_hash, l.expunged_at, cifrai.admin_audit_hash(l) AS calc FROM admin_audit_log l ORDER BY l.chain_seq',
    )
  ).rows;
  let chainOk = chain.length > 40;
  let prev = Buffer.alloc(32);
  let badAt = null;
  chain.forEach((r, i) => {
    if (
      badAt === null &&
      (Number(r.chain_seq) !== i + 1 ||
        Buffer.compare(r.prev_hash, prev) !== 0 ||
        Buffer.compare(r.calc, r.row_hash) !== 0)
    )
      badAt = r.chain_seq;
    prev = r.row_hash;
  });
  chainOk = chainOk && badAt === null;
  check(
    `cadeia de hash intacta em ${chain.length} linhas (${chain.filter((r) => r.expunged_at).length} expurgadas)`,
    chainOk,
    `quebra em chain_seq=${badAt}`,
  );
  check(
    'auditoria sem e-mail/dado pessoal do alvo (reason/details sem @, exceto motivos informados)',
    (await num(mig, `SELECT count(*) AS n FROM admin_audit_log WHERE details LIKE '%@%'`)) === 0,
  );
} catch (e) {
  check('execucao do teste sem excecao inesperada', false, e?.stack ?? String(e));
} finally {
  for (const down of [...sqlTriggers].reverse()) await mig.query(down).catch(() => {});
  await mig.query('DROP FUNCTION IF EXISTS cifrai.zz_test_fail_audit()').catch(() => {});
  await mig.query('DROP FUNCTION IF EXISTS cifrai.zz_test_fail_action()').catch(() => {});
  if (created.users.length)
    await mig
      .query('DELETE FROM users WHERE id = ANY($1::uuid[])', [created.users])
      .catch((e) => console.log('limpeza users:', e.message));
  await mig
    .query('DELETE FROM admin_accounts WHERE email LIKE $1', [`${TAG}-%`])
    .catch((e) => console.log('limpeza admins:', e.message));
  await mig.query('DELETE FROM deletion_ledger WHERE hmac_key_version = 1').catch(() => {});
  await mig.end();
  await bo.end();
  await app.end();
  await ops.end();
  await sched.end();
}
process.exit(failed ? 1 : 0);
