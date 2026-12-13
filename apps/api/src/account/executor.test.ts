import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AccountDeletionExecutor, deletionHmac } from './executor.js';
import type { DeletionExecutionStore } from './types.js';

const KEY = { secret: Buffer.alloc(32, 7), version: 2 };
const UID = '00000000-0000-4000-8000-00000000000A';

describe('deletionHmac', () => {
  it('HMAC-SHA256 do uuid em minusculas, 32 bytes, sem o uuid no resultado', () => {
    const h = deletionHmac(UID, KEY);
    expect(h).toHaveLength(32);
    expect(h.equals(createHmac('sha256', KEY.secret).update(UID.toLowerCase()).digest())).toBe(
      true,
    );
    expect(deletionHmac(UID.toLowerCase(), KEY).equals(h)).toBe(true);
    expect(deletionHmac(UID, { ...KEY, secret: Buffer.alloc(32, 8) }).equals(h)).toBe(false);
  });
});

describe('AccountDeletionExecutor key_mismatch', () => {
  it('para a rodada na primeira recusa de chave e sinaliza keyMismatch', async () => {
    const seen: string[] = [];
    const store: DeletionExecutionStore = {
      listDue: async () => ['a', 'b', 'c'],
      execute: async (id) => {
        seen.push(id);
        return id === 'a' ? { ok: true } : { ok: false, code: 'key_mismatch' };
      },
    };
    const r = await new AccountDeletionExecutor(store, KEY).runDue();
    expect(seen).toEqual(['a', 'b']);
    expect(r).toMatchObject({ executed: 1, denied: 1, failed: 0, keyMismatch: true });
  });
});

describe('AccountDeletionExecutor', () => {
  it('rejeita segredo curto e versao invalida', () => {
    const store = {} as DeletionExecutionStore;
    expect(
      () => new AccountDeletionExecutor(store, { secret: Buffer.alloc(8), version: 1 }),
    ).toThrow();
    expect(() => new AccountDeletionExecutor(store, { ...KEY, version: 0 })).toThrow();
  });

  it('executa cada vencida com o HMAC e a versao, conta recusas e falhas, e continua apos erro', async () => {
    const calls: { id: string; key: Buffer; version: number; requestId: string }[] = [];
    const warns: Record<string, unknown>[] = [];
    const store: DeletionExecutionStore = {
      listDue: async () => [UID, 'b', 'c'],
      execute: async (id, version, key, requestId) => {
        calls.push({ id, key, version, requestId });
        if (id === 'b') return { ok: false, code: 'NOT_DUE' };
        if (id === 'c')
          throw Object.assign(new Error('conexao com dados do usuario'), { code: '08006' });
        return { ok: true };
      },
    };
    const ex = new AccountDeletionExecutor(store, KEY, { warn: (o) => warns.push(o) });
    expect(await ex.runDue()).toEqual({
      due: 3,
      executed: 1,
      denied: 1,
      keyMismatch: false,
      failed: 1,
      dueIds: [UID, 'b', 'c'],
    });
    // N2: o banco calcula o HMAC; o executor entrega a CHAVE (nao o HMAC) e a versao
    expect(calls[0]!.key.equals(KEY.secret)).toBe(true);
    expect(calls[0]!.version).toBe(2);
    expect(calls[0]!.requestId).toMatch(/^deletion-/);
    expect(warns).toEqual([{ code: '08006' }]);
  });
});
