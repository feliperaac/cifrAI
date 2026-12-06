// F1-07 (PostgreSQL): modelo de progresso (ADR-0002 item 8) como cifrai_app.
// Uso: PGHOST=127.0.0.1 PGPORT=5432 PGUSER=cifrai_app PGPASSWORD=... PGDATABASE=cifrai node db/tests/progress-model.mjs
// Prova: privilegios minimos por tabela, ON DELETE CASCADE, constraints (nomes estaveis), INSERT em lote com
// unnest + ON CONFLICT DO NOTHING RETURNING, e cascade da exclusao de conta.
// Tudo em UMA transacao que termina em ROLLBACK; no fim confere que nao sobrou nada. Bind variables sempre.
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';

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
const expectErr = async (name, sql, params, code, constraint) => {
  await client.query('SAVEPOINT sp_expect');
  try {
    await client.query(sql, params);
    check(name, false, 'executou sem erro');
  } catch (e) {
    const ok = e.code === code && (constraint === undefined || e.constraint === constraint);
    check(name, ok, `code=${e.code} constraint=${e.constraint ?? '-'}`);
  }
  await client.query('ROLLBACK TO SAVEPOINT sp_expect');
};
// count(*) e bigint: o pg devolve string.
const count = async (table, where, params) =>
  Number(
    (await client.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params)).rows[0].n,
  );

const TABLES = {
  progress_events: ['INSERT', 'SELECT'],
  sync_devices: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  user_progress_state: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  daily_activity: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  lesson_progress: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  review_cards: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  guest_claims: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
  sessions: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
};

// 1. Privilegios concedidos (so os 4 DML; nada de TRUNCATE/REFERENCES/TRIGGER) e FKs com ON DELETE CASCADE
for (const [t, expected] of Object.entries(TABLES)) {
  const got = (
    await client.query(
      `SELECT privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'cifrai_app' AND table_schema = 'cifrai' AND table_name = $1
        ORDER BY privilege_type`,
      [t],
    )
  ).rows.map((r) => r.privilege_type);
  check(
    `privilegios ${t}`,
    JSON.stringify(got) === JSON.stringify(expected),
    `esperado=${expected} obtido=${got}`,
  );
}
const fks = (
  await client.query(
    `SELECT c.conrelid::regclass::text AS tbl, c.confdeltype AS rule
       FROM pg_constraint c
      WHERE c.contype = 'f' AND c.confrelid = 'cifrai.users'::regclass`,
  )
).rows;
for (const t of Object.keys(TABLES)) {
  const r = fks.find((x) => x.tbl === t || x.tbl === `cifrai.${t}`);
  check(`FK ${t} -> users ON DELETE CASCADE`, r?.rule === 'c', r?.rule);
}
const uq = (
  await client.query(
    `SELECT count(*)::int AS n FROM pg_constraint
      WHERE conname = 'uq_progress_events_server_seq' AND contype = 'u'`,
  )
).rows[0].n;
check('UNIQUE em progress_events.server_seq existe', uq === 1);
const ix = (
  await client.query(
    `SELECT indexdef FROM pg_indexes WHERE schemaname = 'cifrai' AND indexname = 'ix_progress_events_user_received'`,
  )
).rows;
check(
  'indice (user_id, received_at) da F1-23 existe',
  ix.length === 1 && /\(user_id, received_at\)/.test(ix[0].indexdef),
);

await client.query('BEGIN');

// 2. Dados de teste
const tag = randomBytes(4).toString('hex');
const mkUser = async (email) =>
  (
    await client.query("INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id", [
      email,
    ])
  ).rows[0].id;
const userA = await mkUser(`f1-07-a-${tag}@example.invalid`);
const userB = await mkUser(`f1-07-b-${tag}@example.invalid`);
const DEV = randomUUID();

const EV_SQL = `INSERT INTO progress_events
  (id, user_id, device_id, client_seq, event_type, schema_version, content_version, subject_key,
   payload, payload_hash, client_ts, effective_ts, client_tz, local_date, late)
  VALUES ($1, $2, $3, $4, 'lesson.completed', 1, '1', $5, $6, $7, $8, $8, 'America/Rio_Branco', $9, $10)`;
const ev = (user, seq, over = {}) => ({
  id: randomUUID(),
  u: user,
  dev: DEV,
  seq,
  subj: 'u01.l01',
  payload: '{"lessonId":"u01.l01"}',
  hash: randomBytes(32),
  ts: '2026-11-15T12:00:00.000Z',
  d: '2026-11-15',
  late: false,
  ...over,
});
const args = (e) => [e.id, e.u, e.dev, e.seq, e.subj, e.payload, e.hash, e.ts, e.d, e.late];
const insertEv = (e) => client.query(EV_SQL, args(e));

const first = ev(userA, 1);
await insertEv(first);
check('INSERT progress_events (evento valido)', true);
check('SELECT progress_events', (await count('progress_events', 'user_id = $1', [userA])) === 1);

// 3. Menor privilegio em progress_events
await expectErr(
  'UPDATE progress_events negado',
  'UPDATE progress_events SET late = true WHERE user_id = $1',
  [userA],
  '42501',
);
await expectErr(
  'DELETE progress_events negado',
  'DELETE FROM progress_events WHERE user_id = $1',
  [userA],
  '42501',
);
await expectErr('TRUNCATE progress_events negado', 'TRUNCATE progress_events', [], '42501');

// 4. Constraints
await expectErr(
  'CHECK payload IS JSON OBJECT (texto)',
  EV_SQL,
  args(ev(userA, 2, { payload: 'nao-json' })),
  '23514',
  'ck_progress_events_payload',
);
await expectErr(
  'CHECK payload IS JSON OBJECT (array nao e objeto)',
  EV_SQL,
  args(ev(userA, 2, { payload: '[1]' })),
  '23514',
  'ck_progress_events_payload',
);
await expectErr(
  'CHECK payload <= 4000 chars',
  EV_SQL,
  args(ev(userA, 2, { payload: JSON.stringify({ x: 'a'.repeat(4000) }) })),
  '23514',
  'ck_progress_events_payload_size',
);
await expectErr(
  'CHECK payload_hash = 32 bytes',
  EV_SQL,
  args(ev(userA, 2, { hash: randomBytes(16) })),
  '23514',
  'ck_progress_events_hash_len',
);
await expectErr(
  'PK progress_events (eventId duplicado)',
  EV_SQL,
  args(ev(userA, 4, { id: first.id })),
  '23505',
  'pk_progress_events',
);
await expectErr(
  'server_seq e GENERATED ALWAYS (valor explicito negado)',
  `INSERT INTO progress_events (id, user_id, device_id, client_seq, event_type, schema_version, content_version,
     payload, payload_hash, client_ts, effective_ts, client_tz, local_date, server_seq)
   VALUES ($1, $2, $3, 1, 't', 1, '1', '{}', $4, now(), now(), 'UTC', current_date, 1)`,
  [randomUUID(), userA, DEV, randomBytes(32)],
  '428C9',
);
await expectErr(
  'FK progress_events.user_id (usuario inexistente)',
  EV_SQL,
  args(ev(randomUUID(), 5)),
  '23503',
  'fk_progress_events_user',
);
await expectErr(
  'NOT NULL progress_events.payload_hash',
  EV_SQL,
  args(ev(userA, 6, { hash: null })),
  '23502',
);
await expectErr(
  'tipo boolean: late = 2 recusado',
  EV_SQL,
  args(ev(userA, 6, { late: 2 })),
  '22P02',
);
await expectErr(
  'CHECK sessions.client_kind',
  "INSERT INTO sessions (id, user_id, token_hash, client_kind, expires_at, absolute_expires_at) VALUES ($1, $2, $3, 'tv', now(), now())",
  [randomUUID(), userA, randomBytes(32)],
  '23514',
  'ck_sessions_client_kind',
);
await expectErr(
  'CHECK sessions.token_hash = 32 bytes',
  'INSERT INTO sessions (id, user_id, token_hash, expires_at, absolute_expires_at) VALUES ($1, $2, $3, now(), now())',
  [randomUUID(), userA, randomBytes(8)],
  '23514',
  'ck_sessions_token_hash_len',
);
const tokenHash = randomBytes(32);
await client.query(
  'INSERT INTO sessions (id, user_id, token_hash, expires_at, absolute_expires_at) VALUES ($1, $2, $3, now(), now())',
  [randomUUID(), userA, tokenHash],
);
await expectErr(
  'UNIQUE sessions.token_hash',
  'INSERT INTO sessions (id, user_id, token_hash, expires_at, absolute_expires_at) VALUES ($1, $2, $3, now(), now())',
  [randomUUID(), userB, tokenHash],
  '23505',
  'uq_sessions_token_hash',
);

// 5. INSERT em lote (unnest + ON CONFLICT DO NOTHING RETURNING), padrao do ADR-0005
// $1 ids, $2 seqs, $3 device, $4 hashes, $5 user
const BATCH = `INSERT INTO progress_events
  (id, user_id, device_id, client_seq, event_type, schema_version, content_version, payload, payload_hash,
   client_ts, effective_ts, client_tz, local_date)
  SELECT t.id, $5::uuid, $3::uuid, t.seq, 'lesson.completed', 1, '1', '{"a":1}', t.hash,
         now(), now(), 'UTC', current_date
    FROM unnest($1::uuid[], $2::bigint[], $4::bytea[]) AS t(id, seq, hash)
  ON CONFLICT (id) DO NOTHING RETURNING id`;
const ids = [randomUUID(), first.id, randomUUID(), randomUUID()];
const before = await count('progress_events', 'user_id = $1', [userA]);
const rb = await client.query(BATCH, [
  ids,
  [11, 12, 13, 14],
  DEV,
  [randomBytes(32), randomBytes(32), randomBytes(32), randomBytes(32)],
  userA,
]);
const after = await count('progress_events', 'user_id = $1', [userA]);
const got = rb.rows.map((r) => r.id).sort();
const want = [ids[0], ids[2], ids[3]].sort();
check(
  'lote: so o id duplicado e ignorado (ausente do RETURNING)',
  JSON.stringify(got) === JSON.stringify(want),
  `retornados=${got.length}`,
);
check('lote: os demais entram', after - before === 3, `delta=${after - before}`);
const rb2 = await client.query(BATCH, [
  ids,
  [11, 12, 13, 14],
  DEV,
  [randomBytes(32), randomBytes(32), randomBytes(32), randomBytes(32)],
  userA,
]);
check(
  'lote reenviado: idempotente (0 linhas novas)',
  rb2.rowCount === 0 && (await count('progress_events', 'user_id = $1', [userA])) === after,
);
// Corrida entre usuarios: mesmo id vindo de B e ignorado silenciosamente (alvo ON CONFLICT (id)); API reconsulta o dono.
const rb3 = await client.query(BATCH, [[ids[0]], [99], DEV, [randomBytes(32)], userB]);
const owner = (await client.query('SELECT user_id FROM progress_events WHERE id = $1', [ids[0]]))
  .rows[0].user_id;
check(
  'lote: id de outro usuario nao insere nem muda o dono',
  rb3.rowCount === 0 && owner === userA,
);
const seqs = (
  await client.query(
    'SELECT server_seq FROM progress_events WHERE user_id = $1 ORDER BY server_seq',
    [userA],
  )
).rows.map((r) => Number(r.server_seq));
check(
  'server_seq unico e crescente',
  seqs.length > 1 && seqs.every((v, i) => i === 0 || v > seqs[i - 1]),
  `n=${seqs.length}`,
);
const txt = (await client.query('SELECT payload FROM progress_events WHERE id = $1', [first.id]))
  .rows[0].payload;
check('payload gravado byte a byte (text, sem reordenar)', txt === first.payload);

// 6. Projecoes: DML + PK
await client.query('INSERT INTO user_progress_state (user_id) VALUES ($1)', [userA]);
await client.query(
  'UPDATE user_progress_state SET xp_total = $1, state_version = state_version + 1 WHERE user_id = $2',
  [10, userA],
);
await client.query('SELECT xp_total FROM user_progress_state WHERE user_id = $1 FOR UPDATE', [
  userA,
]);
check('user_progress_state insert/update/select for update', true);
await client.query('INSERT INTO sync_devices (user_id, device_id) VALUES ($1, $2)', [userA, DEV]);
await client.query(
  "INSERT INTO daily_activity (user_id, local_date, xp) VALUES ($1, '2026-11-15', 10)",
  [userA],
);
await client.query("INSERT INTO lesson_progress (user_id, lesson_id) VALUES ($1, 'u01.l01')", [
  userA,
]);
await client.query(
  "INSERT INTO review_cards (user_id, card_id, easiness, interval_days, repetitions, due_at) VALUES ($1, 'c01', 2.5, 1, 0, now())",
  [userA],
);
const guest = randomUUID();
await client.query('INSERT INTO guest_claims (guest_id, user_id) VALUES ($1, $2)', [guest, userA]);
await expectErr(
  'PK guest_claims (mesmo guestId por outro usuario)',
  'INSERT INTO guest_claims (guest_id, user_id) VALUES ($1, $2)',
  [guest, userB],
  '23505',
  'pk_guest_claims',
);
await expectErr(
  'PK composta lesson_progress',
  "INSERT INTO lesson_progress (user_id, lesson_id) VALUES ($1, 'u01.l01')",
  [userA],
  '23505',
  'pk_lesson_progress',
);
await expectErr(
  'PK composta sync_devices',
  'INSERT INTO sync_devices (user_id, device_id) VALUES ($1, $2)',
  [userA, DEV],
  '23505',
  'pk_sync_devices',
);
await expectErr(
  'PK daily_activity',
  "INSERT INTO daily_activity (user_id, local_date) VALUES ($1, '2026-11-15')",
  [userA],
  '23505',
  'pk_daily_activity',
);
await expectErr(
  'NOT NULL review_cards.due_at',
  "INSERT INTO review_cards (user_id, card_id, easiness, interval_days, repetitions) VALUES ($1, 'c02', 2.5, 1, 0)",
  [userA],
  '23502',
);
await expectErr(
  'numeric(4,2) review_cards.easiness estoura',
  "INSERT INTO review_cards (user_id, card_id, easiness, interval_days, repetitions, due_at) VALUES ($1, 'c03', 100, 1, 0, now())",
  [userA],
  '22003',
);
await insertEv(ev(userB, 1));
await client.query('INSERT INTO user_progress_state (user_id) VALUES ($1)', [userB]);

const perUser = Object.keys(TABLES);
for (const t of perUser) {
  check(`pre-cascade ${t} tem linhas do usuario A`, (await count(t, 'user_id = $1', [userA])) > 0);
}

// 7. Exclusao de conta: so DELETE FROM users; o cascade apaga tudo, inclusive progress_events (sem DELETE direto)
await client.query('DELETE FROM users WHERE id = $1', [userA]);
for (const t of perUser) {
  check(`cascade ${t} zerado apos DELETE users`, (await count(t, 'user_id = $1', [userA])) === 0);
}
check(
  'cascade nao afeta outro usuario (progress_events de B intacto)',
  (await count('progress_events', 'user_id = $1', [userB])) === 1,
);

// 8. Rollback e verificacao de lixo
await client.query('ROLLBACK');
check(
  'rollback: nenhum usuario de teste sobrou',
  (await count('users', 'email LIKE $1', [`f1-07-%-${tag}@example.invalid`])) === 0,
);
for (const t of perUser) {
  check(
    `rollback: ${t} sem lixo`,
    (await count(t, 'user_id = ANY($1::uuid[])', [[userA, userB]])) === 0,
  );
}
await client.end();
process.exit(failed ? 1 : 0);
