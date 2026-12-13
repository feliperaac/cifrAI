import { z } from 'zod';
import type { DeletionHmacKey } from '../account/executor.js';
import { decodeKey } from '../admin/config.js';

const keySchema = z.string().min(1);

/** Chave atual (DELETION_HMAC_KEY/_VERSION) e antigas (`DELETION_HMAC_KEY_V<n>`), para ledgers de versoes anteriores. */
export function loadDeletionKeys(env: Record<string, string | undefined>): DeletionHmacKey[] {
  const keys: DeletionHmacKey[] = [];
  const add = (raw: string | undefined, version: number): void => {
    const parsed = keySchema.safeParse(raw?.trim());
    const secret = parsed.success ? decodeKey(parsed.data) : undefined;
    if (
      !secret ||
      secret.length < 32 ||
      !Number.isInteger(version) ||
      version < 1 ||
      version > 32767
    ) {
      throw new Error(`Chave de exclusao invalida (versao ${version})`);
    }
    if (!keys.some((k) => k.version === version)) keys.push({ secret, version });
  };
  add(env.DELETION_HMAC_KEY, Number(env.DELETION_HMAC_KEY_VERSION?.trim() || '1'));
  for (const [name, value] of Object.entries(env)) {
    const m = /^DELETION_HMAC_KEY_V(\d{1,5})$/.exec(name);
    if (m?.[1]) add(value, Number(m[1]));
  }
  return keys;
}
