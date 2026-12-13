import { describe, expect, it } from 'vitest';
import { base32Encode, hotp, otpauthUri, totpCode, totpStep, verifyTotp } from './totp.js';

// RFC 6238, apendice B (SHA-1, segredo ASCII "12345678901234567890", 8 digitos).
const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');
const RFC_VECTORS: [number, string][] = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];

describe('TOTP (RFC 6238)', () => {
  it.each(RFC_VECTORS)('vetor do RFC em T=%i', (t, expected) => {
    expect(totpCode(RFC_SECRET, t * 1000, 8)).toBe(expected);
  });

  it('6 digitos = os 6 ultimos do vetor de 8', () => {
    expect(totpCode(RFC_SECRET, 59_000)).toBe('287082');
  });

  it('HOTP: vetores do RFC 4226 (apendice D)', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676'];
    expected.forEach((e, i) => expect(hotp(RFC_SECRET, i)).toBe(e));
  });

  it('janela +-1: aceita passo anterior, atual e seguinte; recusa +-2', () => {
    const now = 1_700_000_000_000;
    const step = totpStep(now);
    for (const d of [-1, 0, 1]) {
      expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step + d), now)).toBe(step + d);
    }
    for (const d of [-2, 2]) {
      expect(verifyTotp(RFC_SECRET, hotp(RFC_SECRET, step + d), now)).toBeNull();
    }
  });

  it('recusa formato invalido sem lancar', () => {
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 456', '１２３４５６']) {
      expect(verifyTotp(RFC_SECRET, bad, 1_700_000_000_000)).toBeNull();
    }
  });

  it('base32 (RFC 4648) e otpauth', () => {
    expect(base32Encode(RFC_SECRET)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const uri = otpauthUri(RFC_SECRET, 'a@b.co');
    expect(uri.startsWith('otpauth://totp/CifrAI%20Admin:a%40b.co?secret=GEZDGNBV')).toBe(true);
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');
  });
});
