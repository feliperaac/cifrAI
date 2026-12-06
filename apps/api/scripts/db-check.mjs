// Teste de conexao PostgreSQL (ADR-0005). Uso (no container da API, ou local com as variaveis):
//   node scripts/db-check.mjs
// Le DATABASE_URL ou PG_HOST, PG_PORT, PG_DATABASE, PG_USER, PG_PASSWORD. Nao imprime a senha.
// PG_CHECK_DDL=1 prova o privilegio minimo: DDL deve ser negado ao papel da aplicacao.
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url && !process.env.PG_PASSWORD) {
  console.error('FALHA: defina DATABASE_URL ou PG_PASSWORD');
  process.exit(2);
}
const target = url
  ? 'DATABASE_URL'
  : `${process.env.PG_HOST ?? 'localhost'}:${process.env.PG_PORT ?? '5432'}/${process.env.PG_DATABASE ?? 'cifrai'}`;

const explain = (err) => {
  const m = String(err?.message ?? err);
  if (err?.code === '28P01') return 'Senha invalida para o papel (ou papel inexistente).';
  if (err?.code === '3D000') return 'Banco inexistente: confira PG_DATABASE.';
  if (err?.code === '28000') return 'Sem permissao de conexao (pg_hba ou CONNECT revogado).';
  if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND/.test(m + (err?.code ?? '')))
    return 'Sem rota/porta para o Postgres. Verifique host, rede do compose e se o servico esta healthy.';
  return 'Erro nao classificado.';
};

const client = new pg.Client({
  ...(url
    ? { connectionString: url }
    : {
        host: process.env.PG_HOST ?? 'localhost',
        port: Number(process.env.PG_PORT ?? 5432),
        database: process.env.PG_DATABASE ?? 'cifrai',
        user: process.env.PG_USER ?? 'cifrai_app',
        password: process.env.PG_PASSWORD,
      }),
  connectionTimeoutMillis: 3000,
  options: '-c timezone=UTC',
});

try {
  await client.connect();
  const ping = await client.query('SELECT 1 AS ok');
  const ctx = await client.query(
    `SELECT current_database() AS db, current_user AS usr, current_schema() AS sch,
            current_setting('timezone') AS tz, version() AS version`,
  );
  console.log(`SELECT 1 -> ${JSON.stringify(ping.rows)}`);
  console.log(`contexto -> ${JSON.stringify(ctx.rows)}`);
  if (process.env.PG_CHECK_DDL === '1') {
    try {
      await client.query('CREATE TABLE cifrai_ddl_probe (x int)');
      await client.query('DROP TABLE cifrai_ddl_probe');
      console.error('FALHA: papel conseguiu executar DDL (privilegio excessivo)');
      process.exitCode = 3;
    } catch (e) {
      console.log(`DDL negado como esperado -> ${String(e.message).split('\n')[0]}`);
    }
  }
  console.log('OK');
} catch (err) {
  console.error(`FALHA ao conectar em ${target}`);
  console.error(String(err?.message ?? err).split('\n')[0]);
  console.error(`Dica: ${explain(err)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
