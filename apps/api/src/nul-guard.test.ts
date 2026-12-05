import { describe, expect, it } from 'vitest';
import { containsNul } from './nul-guard.js';

describe('containsNul', () => {
  it('acha NUL em valores, chaves, arrays e objetos aninhados', () => {
    expect(containsNul('a\u0000b')).toBe(true);
    expect(containsNul({ a: { b: ['x', 'y\u0000'] } })).toBe(true);
    expect(containsNul({ ['k\u0000']: 1 })).toBe(true);
  });
  it('texto literal "\\u0000" (barra + u0000) nao e NUL', () => {
    expect(containsNul('\\u0000')).toBe(false);
    expect(containsNul({ a: 1, b: ['ok', null, true] })).toBe(false);
  });
  it('profundidade absurda e tratada como invalida', () => {
    let v: unknown = 'x';
    for (let i = 0; i < 100; i++) v = { v };
    expect(containsNul(v)).toBe(true);
  });
});
