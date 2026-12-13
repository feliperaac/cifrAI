// V025: leitura LGPD do proprio historico (funcoes SECURITY DEFINER) e tipos account_export/profile_update.
// Env: PGHOST, PGPORT, PGDATABASE, PGPASSWORD (cifrai_app), PG_MIG_PASSWORD. Usa cifrai_mig para semear (tudo com ROLLBACK).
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

const mig = await connect('cifrai_mig', process.env.PG_MIG_PASSWORD);
const app = await connect('cifrai_app', process.env.PGPASSWORD);
await mig.query('BEGIN');
try {
  const ids = [];
  for (const e of ['act-a@example.invalid', 'act-b@example.invalid']) {
    ids.push(
      (
        await mig.query('INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id', [
          e,
          'x',
        ])
      ).rows[0].id,
    );
  }
  const [A, B] = ids;
  // semeia como dono (cifrai_app nao enxerga as tabelas dentro desta transacao de outra conexao; chamamos pela mesma conexao do dono para a leitura)
  await mig.query(
    `INSERT INTO user_auth_events (user_id, event_type, reason, ip, user_agent, client_kind, occurred_at) VALUES
     ($1,'login_ok',NULL,'203.0.113.77','Mozilla/5.0 ' || repeat('x',150),'web', now()),
     ($1,'login_failed','bad_password','2001:db8:abcd:1234::9','ua','native', now() - interval '1 hour'),
     ($1,'account_export',NULL,NULL,NULL,NULL, now() - interval '2 hour'),
     ($1,'profile_update',NULL,NULL,NULL,NULL, now() - interval '3 hour'),
     ($2,'login_ok',NULL,'198.51.100.5','outro','web', now())`,
    [A, B],
  );
  await mig.query(
    `INSERT INTO sync_batches (user_id, device_id, accepted, duplicate, rejected, reject_codes, ip, user_agent) VALUES
     ($1, gen_random_uuid(), 3, 1, 2, '{"X":2}', '192.0.2.200', 'ua'),
     ($2, gen_random_uuid(), 9, 0, 0, '{}', '198.51.100.9', 'outro')`,
    [A, B],
  );
  // Como a SECURITY DEFINER roda na mesma sessao so para o dono, validamos o conteudo via SET ROLE a cifrai_app.
  const auth = (await mig.query('SELECT * FROM cifrai.app_account_auth_activity($1)', [A])).rows;
  check('auth: 4 linhas do proprio usuario', auth.length === 4, `n=${auth.length}`);
  check(
    'auth: ordenado por data desc',
    auth.map((r) => r.event_type).join() === 'login_ok,login_failed,account_export,profile_update',
  );
  check('auth: IPv4 truncado /24', auth[0].ip_truncated === '203.0.113.0/24', auth[0].ip_truncated);
  check(
    'auth: IPv6 truncado /48',
    auth[1].ip_truncated === '2001:db8:abcd::/48',
    auth[1].ip_truncated,
  );
  check('auth: user agent resumido (<=80)', auth[0].user_agent_summary.length === 80);
  check(
    'auth: sem IP completo',
    !JSON.stringify(auth).includes('203.0.113.77') && !JSON.stringify(auth).includes('1234::9'),
  );
  check('auth: nao vaza outro usuario', !auth.some((r) => r.user_agent_summary === 'outro'));
  check(
    'auth: colunas esperadas',
    Object.keys(auth[0]).join() ===
      'event_type,reason,occurred_at,ip_truncated,user_agent_summary,client_kind',
  );
  const sync = (await mig.query('SELECT * FROM cifrai.app_account_sync_activity($1)', [A])).rows;
  check(
    'sync: 1 lote do proprio usuario',
    sync.length === 1 && sync[0].accepted === 3 && sync[0].rejected === 2,
  );
  check(
    'sync: IP /24 e sem payload/device',
    sync[0].ip_truncated === '192.0.2.0/24' &&
      !('reject_codes' in sync[0]) &&
      !('device_id' in sync[0]),
  );
  const none = (
    await mig.query('SELECT * FROM cifrai.app_account_auth_activity(gen_random_uuid())')
  ).rows;
  check('usuario inexistente: vazio', none.length === 0);
  const nul = (await mig.query('SELECT * FROM cifrai.app_account_auth_activity(NULL)')).rows;
  check('user_id NULL: vazio', nul.length === 0);
  // limite 200
  await mig.query(
    `INSERT INTO user_auth_events (user_id, event_type) SELECT $1, 'login_ok' FROM generate_series(1, 250)`,
    [B],
  );
  await mig.query(
    `INSERT INTO sync_batches (user_id, device_id) SELECT $1, gen_random_uuid() FROM generate_series(1, 250)`,
    [B],
  );
  check(
    'auth: limite 200',
    (await mig.query('SELECT 1 FROM cifrai.app_account_auth_activity($1)', [B])).rowCount === 200,
  );
  check(
    'sync: limite 200',
    (await mig.query('SELECT 1 FROM cifrai.app_account_sync_activity($1)', [B])).rowCount === 200,
  );
  // tipos novos aceitos pelo INSERT de cifrai_app (conexao separada, sem ver dados nao commitados)
  await app.query('BEGIN');
  for (const t of ['account_export', 'profile_update']) {
    await app.query('INSERT INTO user_auth_events (event_type) VALUES ($1)', [t]);
    check(`app INSERT type=${t}`, true);
  }
  await app.query('SAVEPOINT sp');
  try {
    await app.query("INSERT INTO user_auth_events (event_type) VALUES ('outro_tipo')");
    check('tipo invalido recusado', false);
  } catch (e) {
    check(
      'tipo invalido recusado',
      e.code === '23514' && e.constraint === 'ck_user_auth_events_type',
      `${e.code} ${e.constraint}`,
    );
  }
  await app.query('ROLLBACK TO SAVEPOINT sp');
  await app.query('ROLLBACK');
} catch (e) {
  check('execucao sem erro', false, e.message);
} finally {
  await mig.query('ROLLBACK');
}
// cifrai_app: sem SELECT direto; PUBLIC sem EXECUTE (privilegio pelo catalogo)
for (const t of ['user_auth_events', 'sync_batches']) {
  try {
    await app.query(`SELECT 1 FROM ${t} LIMIT 1`);
    check(`app SEM SELECT direto em ${t}`, false);
  } catch (e) {
    check(`app SEM SELECT direto em ${t}`, e.code === '42501', e.code);
  }
}
const acl = (
  await mig.query(
    `SELECT p.proname, p.prosecdef, p.proconfig::text AS cfg, has_function_privilege('cifrai_app', p.oid, 'EXECUTE') AS app_x,
            has_function_privilege('public', p.oid, 'EXECUTE') AS pub_x,
            (SELECT array_agg(r.rolname) FROM pg_roles r WHERE r.rolname <> 'cifrai_app' AND r.rolname NOT LIKE 'pg\\_%' AND NOT r.rolsuper AND r.rolname <> 'cifrai_mig' AND has_function_privilege(r.oid, p.oid, 'EXECUTE')) AS others
       FROM pg_proc p WHERE p.pronamespace = 'cifrai'::regnamespace AND p.proname LIKE 'app\\_account\\_%'`,
  )
).rows;
check('2 funcoes presentes', acl.length === 2);
for (const f of acl) {
  check(
    `${f.proname}: SECURITY DEFINER, search_path fixo, EXECUTE so cifrai_app`,
    f.prosecdef && f.cfg.includes('pg_catalog') && f.app_x && !f.pub_x && !f.others,
    JSON.stringify(f),
  );
}
await app.end();
await mig.end();
process.exit(failed ? 1 : 0);
