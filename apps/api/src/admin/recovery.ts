import { randomInt } from 'node:crypto';
import type { PasswordHasher } from '../auth/password.js';

export const RECOVERY_CODE_COUNT = 10;
// Sem I, L, O, U, 0, 1 (ambiguos). 12 caracteres de 30 simbolos: ~58 bits por codigo.
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const GROUPS = 3;
const GROUP_LEN = 4;

/** Normaliza o que o admin digitou: maiusculas, sem separadores. */
export const normalizeRecoveryCode = (raw: string): string =>
  raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () =>
    Array.from({ length: GROUPS }, () =>
      Array.from({ length: GROUP_LEN }, () => ALPHABET[randomInt(ALPHABET.length)]).join(''),
    ).join('-'),
  );
}

/** Hash argon2id (sal proprio) do codigo normalizado; so o hash vai ao banco. */
export const hashRecoveryCode = (hasher: PasswordHasher, code: string): Promise<string> =>
  hasher.hash(normalizeRecoveryCode(code));

/** Hash armazenado que confere com o codigo digitado, ou null. Percorre todos (sem sair cedo por posicao). */
export async function findRecoveryHash(
  hasher: PasswordHasher,
  hashes: readonly string[],
  typed: string,
): Promise<string | null> {
  const code = normalizeRecoveryCode(typed);
  if (code.length !== GROUPS * GROUP_LEN) return null;
  let found: string | null = null;
  for (const h of hashes) {
    if (await hasher.verify(h, code)) found = found ?? h;
  }
  return found;
}
