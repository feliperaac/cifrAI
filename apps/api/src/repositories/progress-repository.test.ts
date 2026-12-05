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
