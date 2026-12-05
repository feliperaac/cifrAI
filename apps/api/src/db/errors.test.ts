import { describe, expect, it } from 'vitest';
import { AppError } from '../errors.js';
import { isUniqueViolation, mapOracleError } from './errors.js';

const ora = (errorNum: number, message: string) => Object.assign(new Error(message), { errorNum });

describe('isUniqueViolation: compara o nome inteiro da constraint', () => {
  const pk = ora(1, 'ORA-00001: unique constraint (CIFRAI_MIG.PK_PROGRESS_EVENTS) violated');
  it('casa o nome exato, com ou sem schema, sem diferenciar caixa', () => {
    expect(isUniqueViolation(pk, 'PK_PROGRESS_EVENTS')).toBe(true);
    expect(
      isUniqueViolation(
        ora(1, 'ORA-00001: unique constraint (pk_progress_events) violated'),
        'PK_PROGRESS_EVENTS',
      ),
    ).toBe(true);
  });
  it('outra constraint, prefixo ou sufixo nao casam', () => {
    expect(isUniqueViolation(pk, 'PROGRESS_EVENTS')).toBe(false);
    expect(isUniqueViolation(pk, 'PK_PROGRESS_EVENTS_X')).toBe(false);
    expect(
      isUniqueViolation(
        ora(1, 'ORA-00001: unique constraint (CIFRAI_MIG.UQ_PROGRESS_EVENTS_SERVER_SEQ) violated'),
        'PK_PROGRESS_EVENTS',
      ),
    ).toBe(false);
    expect(
      isUniqueViolation(
        ora(1, 'ORA-00001: unique constraint (CIFRAI_MIG.PK_PROGRESS_EVENTS_OLD) violated'),
        'PK_PROGRESS_EVENTS',
      ),
    ).toBe(false);
  });
  it('outro codigo ORA ou erro sem numero nunca e violacao de unicidade', () => {
    expect(isUniqueViolation(ora(60, 'PK_PROGRESS_EVENTS'), 'PK_PROGRESS_EVENTS')).toBe(false);
    expect(isUniqueViolation(new Error('PK_PROGRESS_EVENTS'), 'PK_PROGRESS_EVENTS')).toBe(false);
  });
});

describe('mapOracleError', () => {
  it('ORA-00060 (deadlock) vira 503 DB_BUSY com Retry-After de 1 s, sem vazar a mensagem', () => {
    const mapped = mapOracleError(
      ora(60, 'ORA-00060: deadlock detected while waiting for resource CIFRAI_MIG.USERS'),
    ) as AppError;
    expect(mapped).toBeInstanceOf(AppError);
    expect([mapped.statusCode, mapped.code, mapped.retryAfterSeconds]).toEqual([503, 'DB_BUSY', 1]);
    expect(mapped.message).not.toMatch(/ORA|USERS|deadlock/i);
  });
  it('indisponibilidade continua 503 DB_UNAVAILABLE e erro comum nao e mapeado', () => {
    expect(mapOracleError(ora(12541, 'ORA-12541'))).toMatchObject({
      statusCode: 503,
      code: 'DB_UNAVAILABLE',
    });
    expect(mapOracleError(ora(1, 'ORA-00001: unique constraint (X.Y) violated'))).toBeUndefined();
    expect(mapOracleError(ora(942, 'ORA-00942'))).toBeUndefined();
  });
});
