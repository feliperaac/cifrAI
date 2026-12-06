// F0-05 (PostgreSQL): cifrai_app faz DML no schema cifrai e NAO executa DDL.
// Uso (host, com o stack de teste no ar): PGHOST=127.0.0.1 PGPORT=5432 PGUSER=cifrai_app PGPASSWORD=... PGDATABASE=cifrai \
//   node db/tests/app-privileges.mjs        (pg vem de apps/api/node_modules)
// Tudo em transacao com rollback; nao deixa dados. Nao imprime senhas.
import { createRequire } from 'node:module';

const pg = await import('pg')
  .then((m) => m.default)
  .catch(() => createRequire(new URL('../../apps/api/package.json', import.meta.url))('pg'));

const client = new pg.Client({
  host: process.env.PGHOST ?? '127.0.0.1',
  port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER ?? 'cifrai_app',
  password: process.env.PGPASSWORD,
  database: process.env.PGDATABASE ?? 'cifrai',
});
await client.connect();
let failed = false;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${name} ${detail}`);
  if (!ok) failed = true;
};
// Cada tentativa de erro em SAVEPOINT: erro nao deve abortar a transacao inteira.
const expectErr = async (name, sql, params, code, constraint) => {
  await client.query('SAVEPOINT sp');
  try {
    await client.query(sql, params);
    check(name, false, 'executou sem erro');
  } catch (e) {
    const ok = e.code === code && (constraint === undefined || e.constraint === constraint);
    check(name, ok, `code=${e.code} constraint=${e.constraint ?? '-'} ${e.message}`);
  }
  await client.query('ROLLBACK TO SAVEPOINT sp');
};

const who = (
  await client.query(
    "SELECT session_user AS u, current_schema() AS s, current_setting('timezone') AS tz",
  )
).rows[0];
console.log(`session_user/current_schema/timezone: ${JSON.stringify(who)}`);
check('conectado como cifrai_app', who.u === 'cifrai_app');
check('search_path resolve para o schema cifrai', who.s === 'cifrai');
check('timezone da sessao = UTC', who.tz === 'UTC');

await client.query('BEGIN');
const E = 'f0-05@example.invalid';
await client.query('SELECT count(*) FROM users');
check('SELECT users', true);
await client.query('INSERT INTO users (email, password_hash) VALUES ($1, $2)', [E, 'x']);
check('INSERT users', true);
await client.query('UPDATE users SET display_name = $1 WHERE email = $2', ['T', E]);
check('UPDATE users', true);
await client.query('INSERT INTO users (email, google_sub) VALUES ($1, $2)', [
  'g@example.invalid',
  'sub-1',
]);
check('INSERT users so-Google (password_hash NULL)', true);
// V011: a coluna nova herda o privilegio de tabela (default privileges), sem GRANT extra.
await client.query(
  'UPDATE users SET guardian_consent_at = now(), birth_date = $2::date WHERE email = $1',
  ['g@example.invalid', '2011-05-20'],
);
check('UPDATE users.guardian_consent_at (V011)', true);
await expectErr(
  'UNIQUE email',
  'INSERT INTO users (email, password_hash) VALUES ($1, $2)',
  [E, 'x'],
  '23505',
  'uq_users_email',
);
await expectErr(
  'UNIQUE google_sub',
  'INSERT INTO users (email, google_sub) VALUES ($1, $2)',
  ['g2@example.invalid', 'sub-1'],
  '23505',
  'uq_users_google_sub',
);
await expectErr(
  'CHECK email minusculo',
  'INSERT INTO users (email, password_hash) VALUES ($1, $2)',
  ['A@B.C', 'x'],
  '23514',
  'ck_users_email_lower',
);
await expectErr(
  'CHECK email vazio',
  'INSERT INTO users (email, password_hash) VALUES ($1, $2)',
  ['', 'x'],
  '23514',
  'ck_users_email_not_empty',
);
await expectErr(
  'CHECK sem metodo de login',
  'INSERT INTO users (email) VALUES ($1)',
  ['n@example.invalid'],
  '23514',
  'ck_users_login_method',
);
await client.query("INSERT INTO app_settings (setting_key, setting_val) VALUES ('t', '{\"a\":1}')");
check('INSERT app_settings (json valido)', true);
await expectErr(
  'CHECK IS JSON',
  "INSERT INTO app_settings (setting_key, setting_val) VALUES ('t2', 'nao-json')",
  [],
  '23514',
  'ck_app_settings_json',
);
await client.query('DELETE FROM users WHERE email = $1', [E]);
check('DELETE users', true);
await client.query('ROLLBACK');

// DDL negado (SAVEPOINT exige transacao; tudo revertido ao final)
await client.query('BEGIN');
await expectErr(
  'DDL CREATE TABLE no schema cifrai negado',
  'CREATE TABLE cifrai.app_hack (x int)',
  [],
  '42501',
);
await expectErr(
  'DDL CREATE TABLE no schema public negado',
  'CREATE TABLE public.app_hack (x int)',
  [],
  '42501',
);
await expectErr('DDL CREATE SCHEMA negado', 'CREATE SCHEMA app_hack', [], '42501');
await expectErr(
  'DDL ALTER TABLE negado',
  'ALTER TABLE cifrai.users ADD COLUMN hack int',
  [],
  '42501',
);
await expectErr('DDL DROP TABLE negado', 'DROP TABLE cifrai.users', [], '42501');
await expectErr('TRUNCATE negado', 'TRUNCATE TABLE cifrai.users', [], '42501');
await expectErr(
  'CREATE INDEX negado',
  'CREATE INDEX ix_hack ON cifrai.users (locale)',
  [],
  '42501',
);
await expectErr('CREATE ROLE negado', 'CREATE ROLE hack_role', [], '42501');

// Escopo: DML so no schema cifrai
const sch = (
  await client.query(
    `SELECT n.nspname, has_schema_privilege(n.nspname, 'CREATE') AS can_create
     FROM pg_namespace n WHERE n.nspname IN ('cifrai', 'public')`,
  )
).rows;
check(
  'sem CREATE em cifrai nem em public',
  sch.every((r) => !r.can_create),
  JSON.stringify(sch),
);
const foreign = (
  await client.query(
    `SELECT table_schema, table_name, privilege_type FROM information_schema.role_table_grants
    WHERE grantee = 'cifrai_app' AND table_schema <> 'cifrai'`,
  )
).rows;
check(
  'nenhum privilegio de tabela fora do schema cifrai',
  foreign.length === 0,
  JSON.stringify(foreign),
);
// Large objects escapam do GRANT por tabela e do pg_dump --no-large-objects; a app nao os usa (infra/postgres/init/lib/lo-hardening.sql).
await expectErr('lo_from_bytea negado ao app', "SELECT lo_from_bytea(0, 'x'::bytea)", [], '42501');
await expectErr('lo_create negado ao app', 'SELECT lo_create(0)', [], '42501');
await expectErr('lo_creat negado ao app', 'SELECT lo_creat(-1)', [], '42501');
await expectErr('SELECT em pg_authid negado', 'SELECT 1 FROM pg_authid', [], '42501');
const otherDb = await client.query(
  `SELECT datname FROM pg_database WHERE datallowconn AND has_database_privilege(datname, 'CONNECT') ORDER BY 1`,
);
check(
  'CONNECT so no banco cifrai',
  JSON.stringify(otherDb.rows.map((r) => r.datname)) === '["cifrai"]',
  JSON.stringify(otherDb.rows),
);
const hist = await client.query(`SELECT to_regclass('cifrai.flyway_schema_history') AS t`);
const histGrant = hist.rows[0].t
  ? (
      await client.query(
        `SELECT has_table_privilege('cifrai.flyway_schema_history', 'SELECT') AS s`,
      )
    ).rows[0].s
  : false;
check(
  'historico do Flyway inacessivel ao app',
  !histGrant,
  `existe=${Boolean(hist.rows[0].t)} select=${histGrant}`,
);
await client.query('ROLLBACK');
await client.end();
process.exit(failed ? 1 : 0);
