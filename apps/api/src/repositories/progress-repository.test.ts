import { describe, expect, it } from 'vitest';
import { duplicateIndexesFromBatchErrors } from './progress-repository.js';

const PK = 'ORA-00001: unique constraint (CIFRAI_MIG.PK_PROGRESS_EVENTS) violated';

describe('duplicateIndexesFromBatchErrors', () => {
  it('formato thin (sem errorNum): extrai ORA-00001 da mensagem', () => {
    expect(duplicateIndexesFromBatchErrors([{ message: PK, offset: 3 }])).toEqual([3]);
  });
  it('formato com errorNum tambem funciona', () => {
    expect(duplicateIndexesFromBatchErrors([{ errorNum: 1, message: PK, offset: 0 }])).toEqual([0]);
  });
  it('ORA-00001 de constraint com nome parecido ou de outra tabela nao e corrida na PK', () => {
    for (const name of ['PK_PROGRESS_EVENTS_OLD', 'UQ_PK_PROGRESS_EVENTS', 'PK_GUEST_CLAIMS']) {
      expect(() =>
        duplicateIndexesFromBatchErrors([
          { message: `ORA-00001: unique constraint (CIFRAI_MIG.${name}) violated`, offset: 2 },
        ]),
      ).toThrow('ORA-00001');
    }
    // misturado a uma corrida legitima, o erro estranho ainda derruba o lote (nada e engolido)
    expect(() =>
      duplicateIndexesFromBatchErrors([
        { message: PK, offset: 0 },
        {
          message: 'ORA-00001: unique constraint (CIFRAI_MIG.PK_GUEST_CLAIMS) violated',
          offset: 1,
        },
      ]),
    ).toThrow('ORA-00001');
  });

  it('outro erro ou outra constraint lanca com o codigo real', () => {
    expect(() =>
      duplicateIndexesFromBatchErrors([{ message: 'ORA-12899: value too large', offset: 1 }]),
    ).toThrow('ORA-12899');
    expect(() =>
      duplicateIndexesFromBatchErrors([
        {
          message: 'ORA-00001: unique constraint (X.UQ_PROGRESS_EVENTS_SERVER_SEQ) violated',
          offset: 1,
        },
      ]),
    ).toThrow('ORA-00001');
    expect(() => duplicateIndexesFromBatchErrors([{ message: 'xyz', offset: 1 }])).toThrow(
      'erro desconhecido',
    );
  });
});
