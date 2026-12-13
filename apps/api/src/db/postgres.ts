import pg, { type PoolClient } from 'pg';
import type { PostgresConfig } from '../config.js';

export type { PoolClient };

/** Contrato minimo usado pelas rotas; permite injetar um fake nos testes. */
export interface Database {
  /** Executa `SELECT 1`; rejeita se o banco nao responder. */
  ping(timeoutMs: number): Promise<void>;
  /** Empresta uma conexao do pool e a devolve em `finally`. Sem BEGIN/COMMIT implicito. */
  withConnection<T>(fn: (conn: PoolClient) => Promise<T>): Promise<T>;
  /** Uma transacao: COMMIT se `fn` resolver, ROLLBACK se rejeitar. */
  withTransaction<T>(fn: (conn: PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** bigint (OID 20) como number; acima de 2^53-1 falha em vez de perder precisao em silencio. */
export function parseBigint(value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error('bigint fora do intervalo seguro do JavaScript');
  return n;
}

const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_NUMERIC = 1700;

/** Parsers por pool (sem tocar nos globais do `pg`): int8 -> number, date -> 'YYYY-MM-DD', numeric -> number. */
export const typeParsers = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (oid === OID_INT8) return parseBigint;
    if (oid === OID_DATE) return (v: string) => v;
    if (oid === OID_NUMERIC) {
      return (v: string) => {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new Error('numeric invalido');
        return n;
      };
    }
    return pg.types.getTypeParser(oid, format as 'text');
  },
};

/** Erro de cliente ocioso do pool: sem listener o processo cai. Sem dados do usuario no log. */
function logIdleError(err: Error): void {
  console.error(
    JSON.stringify({
      level: 'error',
      msg: 'postgres idle client error',
      code: (err as { code?: string }).code,
      error: err.message.split('\n')[0],
    }),
  );
}

function isConnectionBroken(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  const msg = String((err as Error | null)?.message ?? '');
  return (
    (typeof code === 'string' && /^(08|57P0[1-3])/.test(code)) ||
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    /Connection terminated|not queryable/i.test(msg)
  );
}

export interface PostgresDatabase extends Database {
  readonly pool: pg.Pool;
}

/** Cria o pool unico do processo. Nao conecta ate a primeira consulta (a API sobe mesmo com o banco fora). */
export function createPostgresDatabase(
  cfg: PostgresConfig,
  opts: { onPoolError?: (err: Error) => void; applicationName?: string } = {},
): PostgresDatabase {
  const pool = new pg.Pool({
    ...(cfg.connectionString
      ? { connectionString: cfg.connectionString }
      : {
          host: cfg.host,
          port: cfg.port,
          database: cfg.database,
          user: cfg.user,
          ...(cfg.password !== undefined ? { password: cfg.password } : {}),
        }),
    max: cfg.poolMax,
    connectionTimeoutMillis: 3000,
    idleTimeoutMillis: 30_000,
    keepAlive: true,
    // Fixa UTC na sessao mesmo que o papel nao tenha o ALTER ROLE.
    options: '-c timezone=UTC',
    application_name: opts.applicationName ?? 'cifrai-api',
    types: typeParsers,
  });
  pool.on('error', opts.onPoolError ?? logIdleError);

  const withConnection = async <T>(fn: (conn: PoolClient) => Promise<T>): Promise<T> => {
    const conn = await pool.connect();
    let discard = false;
    try {
      return await fn(conn);
    } catch (err) {
      // Conexao possivelmente quebrada (rede, terminacao): nao volta ao pool.
      if (isConnectionBroken(err)) discard = true;
      throw err;
    } finally {
      conn.release(discard);
    }
  };

  return {
    pool,
    ping: (timeoutMs) =>
      withConnection(async (conn) => {
        // `query_timeout` existe no runtime do pg, mas falta no tipo QueryConfig.
        const probe: pg.QueryConfig & { query_timeout: number } = {
          text: 'SELECT 1',
          query_timeout: timeoutMs,
        };
        await conn.query(probe);
      }),
    withConnection,
    withTransaction: (fn) =>
      withConnection(async (conn) => {
        await conn.query('BEGIN');
        try {
          const result = await fn(conn);
          await conn.query('COMMIT');
          return result;
        } catch (err) {
          await conn.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }),
    async close() {
      await pool.end();
    },
  };
}
