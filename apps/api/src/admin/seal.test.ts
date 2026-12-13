import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { openSecret, sealSecret } from './seal.js';

const key = randomBytes(32);
const id = '11111111-1111-4111-8111-111111111111';

describe('segredo TOTP cifrado (AES-256-GCM)', () => {
  it('ida e volta; o blob nao contem o segredo em claro', () => {
    const secret = randomBytes(20);
    const blob = sealSecret(key, secret, id);
    expect(blob.includes(secret)).toBe(false);
    expect(openSecret(key, blob, id)?.equals(secret)).toBe(true);
  });

  it('IV aleatorio: o mesmo segredo gera blobs diferentes', () => {
    const s = randomBytes(20);
    expect(sealSecret(key, s, id).equals(sealSecret(key, s, id))).toBe(false);
  });

  it('recusa outra chave, outro admin (AAD), adulteracao e blob curto', () => {
    const blob = sealSecret(key, randomBytes(20), id);
    expect(openSecret(randomBytes(32), blob, id)).toBeNull();
    expect(openSecret(key, blob, '22222222-2222-4222-8222-222222222222')).toBeNull();
    const t = Buffer.from(blob);
    t[t.length - 1] = t[t.length - 1]! ^ 1;
    expect(openSecret(key, t, id)).toBeNull();
    expect(openSecret(key, blob.subarray(0, 10), id)).toBeNull();
  });
});
