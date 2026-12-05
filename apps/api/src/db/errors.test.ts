import { describe, expect, it } from 'vitest';
import { AppError } from '../errors.js';
import { isUniqueViolation, mapDatabaseError } from './errors.js';

const pgErr = (code: string, message: string, constraint?: string) =>
  Object.assign(new Error(message), { code, ...(constraint ? { constraint } : {}) });

describe('isUniqueViolation: compara o nome inteiro da constraint', () => {
  const pk = pgErr('23505', 'duplicate key value violates unique constraint', 'pk_progress_events');
  it('casa o nome exato', () => {
    expect(isUniqueViolation(pk, 'pk_progress_events')).toBe(true);
  });
  it('outra constraint, prefixo ou sufixo nao casam', () => {
    expect(isUniqueViolation(pk, 'progress_events')).toBe(false);
    expect(isUniqueViolation(pk, 'pk_progress_events_x')).toBe(false);
    expect(
      isUniqueViolation(
        pgErr('23505', 'dup', 'uq_progress_events_server_seq'),
        'pk_progress_events',
      ),
    ).toBe(false);
    expect(
      isUniqueViolation(pgErr('23505', 'dup', 'pk_progress_events_old'), 'pk_progress_events'),
    ).toBe(false);
  });
  it('outro SQLSTATE, erro sem codigo ou sem constraint nunca e violacao de unicidade', () => {
    expect(
      isUniqueViolation(pgErr('23503', 'fk', 'pk_progress_events'), 'pk_progress_events'),
    ).toBe(false);
    expect(isUniqueViolation(new Error('pk_progress_events'), 'pk_progress_events')).toBe(false);
    expect(isUniqueViolation(pgErr('23505', 'dup'), 'pk_progress_events')).toBe(false);
    expect(isUniqueViolation(null, 'x')).toBe(false);
  });
});

describe('mapDatabaseError', () => {
  it.each([
    ['40P01', 'deadlock detected'],
    ['40001', 'could not serialize access'],
    ['55P03', 'could not obtain lock on row in relation "users"'],
    ['57014', 'canceling statement due to statement timeout'],
  ])('%s vira 503 DB_BUSY com Retry-After de 1 s, sem vazar a mensagem', (code, message) => {
    const mapped = mapDatabaseError(pgErr(code, message)) as AppError;
    expect(mapped).toBeInstanceOf(AppError);
    expect([mapped.statusCode, mapped.code, mapped.retryAfterSeconds]).toEqual([503, 'DB_BUSY', 1]);
    expect(mapped.message).not.toMatch(/deadlock|users|timeout|serialize/i);
  });

  it.each([
    ['08006', 'connection failure'],
    ['08001', 'unable to connect'],
    ['57P01', 'terminating connection due to administrator command'],
    ['57P02', 'crash shutdown'],
    ['57P03', 'the database system is starting up'],
    ['53300', 'too many connections for role'],
    ['ECONNREFUSED', 'connect ECONNREFUSED 10.0.0.1:5432'],
    ['ETIMEDOUT', 'connect ETIMEDOUT'],
  ])('%s vira 503 DB_UNAVAILABLE', (code, message) => {
    const mapped = mapDatabaseError(pgErr(code, message)) as AppError;
    expect([mapped.statusCode, mapped.code, mapped.retryAfterSeconds]).toEqual([
      503,
      'DB_UNAVAILABLE',
      undefined,
    ]);
    expect(mapped.message).not.toMatch(/10\.0\.0\.1|role|connect/i);
  });

  it('timeout do pool e conexao derrubada (erros sem codigo) viram DB_UNAVAILABLE', () => {
    for (const m of [
      'timeout exceeded when trying to connect',
      'Connection terminated unexpectedly',
      'Connection terminated due to connection timeout',
    ]) {
      expect(mapDatabaseError(new Error(m))).toMatchObject({
        statusCode: 503,
        code: 'DB_UNAVAILABLE',
      });
    }
  });

  it('erros comuns nao sao mapeados (seguem como 500 generico)', () => {
    expect(mapDatabaseError(pgErr('23505', 'dup', 'uq_users_email'))).toBeUndefined();
    expect(mapDatabaseError(pgErr('42P01', 'relation does not exist'))).toBeUndefined();
    expect(mapDatabaseError(pgErr('22021', 'invalid byte sequence'))).toBeUndefined();
    expect(mapDatabaseError(new Error('boom'))).toBeUndefined();
    expect(mapDatabaseError(undefined)).toBeUndefined();
  });
});
