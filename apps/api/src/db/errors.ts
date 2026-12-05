import { AppError } from '../errors.js';

const field = (err: unknown, name: 'code' | 'constraint'): string | undefined => {
  const v = (err as Record<string, unknown> | null | undefined)?.[name];
  return typeof v === 'string' ? v : undefined;
};

/** 23505 (violacao de unicidade) da constraint dada, ex.: `uq_users_email`; compara o nome inteiro. */
export function isUniqueViolation(err: unknown, constraint: string): boolean {
  return field(err, 'code') === '23505' && field(err, 'constraint') === constraint;
}

/**
 * Concorrencia: deadlock (40P01), falha de serializacao (40001), lock indisponivel/lock_timeout (55P03) e
 * statement_timeout (57014). O Postgres desfaz a transacao; o cliente repete (o sync e idempotente).
 */
const BUSY_SQLSTATE = new Set(['40P01', '40001', '55P03', '57014']);

/** 57P01-03 (shutdown/crash/cannot connect now) e 53300 (too many connections). */
const UNAVAILABLE_SQLSTATE = new Set(['57P01', '57P02', '57P03', '53300']);

const UNAVAILABLE_NODE_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);

// Erros do `pg` sem codigo: espera do pool esgotada e conexao derrubada.
const UNAVAILABLE_MESSAGE =
  /timeout exceeded when trying to connect|Connection terminated|not queryable|Client was closed/i;

/**
 * Mapeia falhas de infraestrutura do PostgreSQL/pool para erro de dominio 503, sem vazar a mensagem
 * original. Outros erros seguem como 500 generico (o handler global registra o detalhe no log).
 */
export function mapDatabaseError(err: unknown): AppError | undefined {
  const code = field(err, 'code');
  const msg = String((err as Error | undefined)?.message ?? '');
  if (code !== undefined && BUSY_SQLSTATE.has(code)) {
    return new AppError(503, 'DB_BUSY', 'Servico ocupado. Tente novamente em instantes.', 1);
  }
  if (
    code !== undefined &&
    (UNAVAILABLE_SQLSTATE.has(code) || code.startsWith('08') || UNAVAILABLE_NODE_CODES.has(code))
  ) {
    return new AppError(503, 'DB_UNAVAILABLE', 'Servico temporariamente indisponivel.');
  }
  if (code === undefined && UNAVAILABLE_MESSAGE.test(msg)) {
    return new AppError(503, 'DB_UNAVAILABLE', 'Servico temporariamente indisponivel.');
  }
  return undefined;
}
