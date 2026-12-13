// V023: user_auth_events.reason aceita 'deletion_not_pending'; mantem os motivos antigos e recusa invalidos.
// Env: PGHOST, PGPORT, PGDATABASE, PGPASSWORD (cifrai_app), PG_MIG_PASSWORD. Tudo em transacao com ROLLBACK.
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

const app = await connect('cifrai_app', process.env.PGPASSWORD);
await app.query('BEGIN');
for (const r of [
  'bad_password',
  'unknown_email',
  'rate_limited',
  'account_disabled',
  'pending_deletion',
  'deletion_not_pending',
]) {
  await app.query('SAVEPOINT sp');
  try {
    await app.query(
      "INSERT INTO user_auth_events (event_type, reason) VALUES ('login_failed', $1)",
      [r],
    );
    check(`app INSERT reason=${r}`, true);
  } catch (e) {
    check(`app INSERT reason=${r}`, false, e.message);
    await app.query('ROLLBACK TO SAVEPOINT sp');
  }
}
await app.query("INSERT INTO user_auth_events (event_type) VALUES ('login_failed')");
check('app INSERT reason NULL', true);
for (const bad of ['outro', 'deletion_not_pending ', 'DELETION_NOT_PENDING', '']) {
  await app.query('SAVEPOINT sp');
  try {
    await app.query(
      "INSERT INTO user_auth_events (event_type, reason) VALUES ('login_failed', $1)",
      [bad],
    );
    check(`reason invalido recusado (${JSON.stringify(bad)})`, false, 'executou sem erro');
  } catch (e) {
    check(
      `reason invalido recusado (${JSON.stringify(bad)})`,
      e.code === '23514' && e.constraint === 'ck_user_auth_events_reason',
      `code=${e.code} ${e.constraint}`,
    );
  }
  await app.query('ROLLBACK TO SAVEPOINT sp');
}
await app.query('ROLLBACK');
await app.end();

const mig = await connect('cifrai_mig', process.env.PG_MIG_PASSWORD);
const cons = (
  await mig.query(
    `SELECT conname, convalidated FROM pg_constraint WHERE conrelid = 'cifrai.user_auth_events'::regclass AND contype = 'c' ORDER BY conname`,
  )
).rows;
const names = cons.map((r) => r.conname);
for (const n of [
  'ck_user_auth_events_reason',
  'ck_user_auth_events_type',
  'ck_user_auth_events_client_kind',
]) {
  check(`constraint ${n} presente`, names.includes(n), names.join(','));
}
check(
  'todas as CHECK validadas',
  cons.every((r) => r.convalidated),
);
const def = (
  await mig.query(
    `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'ck_user_auth_events_reason'`,
  )
).rows[0].d;
check(
  'definicao inclui deletion_not_pending e pending_deletion',
  def.includes('deletion_not_pending') && def.includes('pending_deletion'),
  def,
);
await mig.end();
process.exit(failed ? 1 : 0);
