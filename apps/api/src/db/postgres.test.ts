import { describe, expect, it } from 'vitest';
import { createPostgresDatabase, parseBigint, typeParsers } from './postgres.js';

describe('parsers de tipo do pg', () => {
  it('bigint vira number e recusa valor fora do intervalo seguro', () => {
    expect(parseBigint('42')).toBe(42);
    expect(parseBigint('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => parseBigint('9007199254740993')).toThrow(/bigint/);
    expect((typeParsers.getTypeParser(20) as (v: string) => unknown)('7')).toBe(7);
  });
  it('date fica como string YYYY-MM-DD e numeric como number', () => {
    expect((typeParsers.getTypeParser(1082) as (v: string) => unknown)('2026-12-05')).toBe(
      '2026-12-05',
    );
    expect((typeParsers.getTypeParser(1700) as (v: string) => unknown)('2.60')).toBe(2.6);
  });
  it('demais tipos usam o parser padrao (timestamptz vira Date)', () => {
    const parse = typeParsers.getTypeParser(1184) as (v: string) => unknown;
    expect(parse('2026-12-05 10:00:00+00')).toBeInstanceOf(Date);
  });
});

describe('pool', () => {
  it('registra o listener de erro (sem ele um erro de cliente ocioso derruba o processo)', async () => {
    const db = createPostgresDatabase({
      connectionString: undefined,
      host: '127.0.0.1',
      port: 1,
      database: 'x',
      user: 'u',
      password: 'p',
      poolMax: 1,
    });
    expect(db.pool.listenerCount('error')).toBeGreaterThan(0);
    await db.close();
  });
});
