import { describe, expect, it } from 'vitest';
import { ageBand, validateAge } from './ageGate';

const TODAY = '2026-12-06';

describe('ageBand', () => {
  it.each([
    ['', 'unknown'],
    ['2026-02-30', 'invalid'],
    ['2999-01-01', 'invalid'], // futura de verdade: o schema compara com o relógio real
    ['1899-12-31', 'invalid'],
    ['2013-12-07', 'under'], // 12 anos e 364 dias
    ['2013-12-06', 'minor'], // faz 13 hoje
    ['2008-12-07', 'minor'], // 17 anos e 364 dias
    ['2008-12-06', 'adult'], // faz 18 hoje
    ['1990-05-10', 'adult'],
  ] as const)('%s -> %s', (birth, band) => {
    expect(ageBand(birth, TODAY)).toBe(band);
  });
});

describe('validateAge', () => {
  it('menor de 13 e data futura têm erro no campo', () => {
    expect(validateAge('2020-01-01', false, TODAY).birthDate).toBe('account.error.underage');
    expect(validateAge('2027-01-01', false, TODAY).birthDate).toBe('account.error.birthFuture');
    expect(validateAge('', false, TODAY).birthDate).toBe('account.error.birthRequired');
  });

  it('13 a 17 exige a autorização; 18+ não', () => {
    expect(validateAge('2010-01-01', false, TODAY).guardian).toBe('account.error.guardianRequired');
    expect(validateAge('2010-01-01', true, TODAY)).toEqual({});
    expect(validateAge('2000-01-01', false, TODAY)).toEqual({});
  });
});
