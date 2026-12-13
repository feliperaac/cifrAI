import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * AES-256-GCM do segredo TOTP em repouso (V014: `totp_secret_enc`). Formato: `versao(1) | iv(12) | tag(16) | cifra`.
 * O AAD amarra o blob ao admin: copiar o blob de uma conta para outra nao decifra. Rotacao de chave: bumpar `VERSION`
 * e aceitar as duas na leitura (fora do escopo desta fatia; perder a chave exige `reset-totp` pelo CLI).
 */
export function sealSecret(key: Buffer, plaintext: Buffer, adminId: string): Buffer {
  if (key.length !== 32) throw new Error('chave AES invalida');
  const iv = randomBytes(IV_BYTES);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(`cifrai-admin-totp:${adminId}`));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), ct]);
}

/** null se o blob estiver adulterado, for de outro admin, de outra chave ou de outra versao (nunca lanca). */
export function openSecret(key: Buffer, blob: Buffer, adminId: string): Buffer | null {
  if (key.length !== 32 || blob.length <= 1 + IV_BYTES + TAG_BYTES || blob[0] !== VERSION)
    return null;
  try {
    const d = createDecipheriv('aes-256-gcm', key, blob.subarray(1, 1 + IV_BYTES));
    d.setAAD(Buffer.from(`cifrai-admin-totp:${adminId}`));
    d.setAuthTag(blob.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES));
    return Buffer.concat([d.update(blob.subarray(1 + IV_BYTES + TAG_BYTES)), d.final()]);
  } catch {
    return null;
  }
}
