import { indexedDB as fakeIndexedDB } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { newUuid } from '../progress/uuid';
import { DB_NAME } from './idbStorage';
import { createProgressStorage, type ProgressStorage } from './storage';
import { addLesson, idsOf, lessonRecord } from './testSupport';

const newFactory = () => new (fakeIndexedDB.constructor as new () => IDBFactory)();
const AT = '2026-11-15T15:00:00.000Z';

function contract(name: string, make: () => ProgressStorage) {
  describe(`ProgressStorage (${name})`, () => {
    let storage: ProgressStorage;
    beforeEach(() => {
      storage = make();
    });

    it('começa vazio e cria deviceId/guestId estáveis', async () => {
      expect(await storage.list('guest')).toEqual([]);
      const a = await storage.identity();
      const b = await storage.identity();
      expect(a).toEqual(b);
      expect(a.deviceId).toMatch(/^[0-9a-f-]{36}$/);
      expect(a.guestId).not.toBe(a.deviceId);
    });

    it('aloca clientSeq monotônico por aparelho, compartilhado entre convidado e conta', async () => {
      await addLesson(storage, 'guest');
      await addLesson(storage, 'account');
      await addLesson(storage, 'guest');
      const all = [...(await storage.list('guest')), ...(await storage.list('account'))];
      expect(all.map((r) => r.event.clientSeq).sort()).toEqual([1, 2, 3]);
      expect(new Set(all.map((r) => r.event.deviceId)).size).toBe(1);
    });

    it('é atômico: appends concorrentes não repetem clientSeq', async () => {
      await Promise.all(Array.from({ length: 25 }, () => addLesson(storage, 'account')));
      const seqs = (await storage.list('account')).map((r) => r.event.clientSeq);
      expect(seqs).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    });

    it('é idempotente por eventId e o duplicado não consome sequência', async () => {
      const id = newUuid();
      expect(await storage.append('guest', id, (m) => lessonRecord(id, m))).toBe('added');
      let built = false;
      expect(
        await storage.append('guest', id, (m) => {
          built = true;
          return lessonRecord(id, m);
        }),
      ).toBe('duplicate');
      expect(built).toBe(false);
      await addLesson(storage, 'guest');
      expect((await storage.list('guest')).map((r) => r.event.clientSeq)).toEqual([1, 2]);
    });

    it('falha no build não grava nada nem consome sequência', async () => {
      await expect(
        storage.append('guest', newUuid(), () => {
          throw new Error('payload inválido');
        }),
      ).rejects.toThrow();
      expect(await storage.list('guest')).toEqual([]);
      await addLesson(storage, 'guest');
      expect((await storage.list('guest'))[0]?.event.clientSeq).toBe(1);
    });

    it('resolve: aceitos saem do outbox e ficam "não refletidos"; rejeitados vão para a quarentena', async () => {
      const ok = await addLesson(storage, 'account');
      const bad = await addLesson(storage, 'account');
      const pending = await addLesson(storage, 'account');
      await storage.resolve(
        'account',
        { accepted: [ok], rejected: [{ eventId: bad, code: 'INVALID_PAYLOAD' }] },
        AT,
      );
      expect(idsOf(await storage.list('account'))).toEqual([pending]);
      expect(idsOf(await storage.listUnreflected())).toEqual([ok]);
      const quarantine = await storage.listQuarantine();
      expect(quarantine).toHaveLength(1);
      expect(quarantine[0]).toMatchObject({
        eventId: bad,
        scope: 'account',
        code: 'INVALID_PAYLOAD',
        at: AT,
      });
      expect(quarantine[0]?.record.event.eventId).toBe(bad);
      expect(await storage.counts()).toEqual({ guest: 0, account: 1, quarantined: 1 });
    });

    it('resolve é idempotente (reaplicar não duplica nem falha)', async () => {
      const id = await addLesson(storage, 'account');
      const resolution = { accepted: [id], rejected: [] };
      await storage.resolve('account', resolution, AT);
      await storage.resolve('account', resolution, AT);
      expect(idsOf(await storage.listUnreflected())).toEqual([id]);
      expect(await storage.currentAckSeq()).toBe(1);
    });

    it('um eventId já confirmado não é gravado de novo (sem XP duplicado)', async () => {
      const id = newUuid();
      await storage.append('account', id, (m) => lessonRecord(id, m));
      await storage.resolve('account', { accepted: [id], rejected: [] }, AT);
      expect(await storage.append('account', id, (m) => lessonRecord(id, m))).toBe('duplicate');
      expect(await storage.list('account')).toEqual([]);
    });

    it('applySnapshot guarda o estado e libera só os confirmados que ele cobre', async () => {
      const first = await addLesson(storage, 'account');
      await storage.resolve('account', { accepted: [first], rejected: [] }, AT);
      const covers = await storage.currentAckSeq();
      const second = await addLesson(storage, 'account');
      await storage.resolve('account', { accepted: [second], rejected: [] }, AT);
      await storage.applySnapshot({ any: 'snapshot' }, covers);
      expect(await storage.readMeta('snapshot')).toEqual({ any: 'snapshot' });
      expect(idsOf(await storage.listUnreflected())).toEqual([second]);
    });

    it('wipeAccount apaga a conta e preserva o convidado e a identidade', async () => {
      const guest = await addLesson(storage, 'guest');
      const mine = await addLesson(storage, 'account');
      const sent = await addLesson(storage, 'account');
      await storage.resolve(
        'account',
        { accepted: [sent], rejected: [{ eventId: mine, code: 'X' }] },
        AT,
      );
      await storage.writeMeta('session', { mode: 'account', userId: 'u' });
      await storage.writeMeta('snapshot', { s: 1 });
      const before = await storage.identity();
      await storage.wipeAccount();
      expect(idsOf(await storage.list('guest'))).toEqual([guest]);
      expect(await storage.counts()).toEqual({ guest: 1, account: 0, quarantined: 0 });
      expect(await storage.listUnreflected()).toEqual([]);
      expect(await storage.readMeta('session')).toBeUndefined();
      expect(await storage.readMeta('snapshot')).toBeUndefined();
      expect(await storage.identity()).toEqual(before);
    });

    it('discardGuest apaga só o outbox do convidado', async () => {
      await addLesson(storage, 'guest');
      await addLesson(storage, 'account');
      await storage.discardGuest();
      expect(await storage.counts()).toEqual({ guest: 0, account: 1, quarantined: 0 });
    });

    it('wipeAll apaga tudo e o uso seguinte tem deviceId, guestId e clientSeq novos', async () => {
      await addLesson(storage, 'guest');
      const before = await storage.identity();
      await storage.wipeAll();
      expect(await storage.counts()).toEqual({ guest: 0, account: 0, quarantined: 0 });
      await addLesson(storage, 'guest');
      const after = await storage.identity();
      expect(after.deviceId).not.toBe(before.deviceId);
      expect(after.guestId).not.toBe(before.guestId);
      expect((await storage.list('guest'))[0]?.event.clientSeq).toBe(1);
    });

    it('notifica quem assinou a cada mudança e para depois de cancelar', async () => {
      let calls = 0;
      const stop = storage.subscribe(() => (calls += 1));
      await addLesson(storage, 'guest');
      expect(calls).toBe(1);
      stop();
      await addLesson(storage, 'guest');
      expect(calls).toBe(1);
    });
  });
}

contract('memória', () => createProgressStorage());
contract('IndexedDB (fake-indexeddb)', () => createProgressStorage({ factory: newFactory() }));

describe('IndexedDB: persistência e dados inválidos', () => {
  it('sobrevive a reabrir o banco e mantém identidade, sequência e confirmados', async () => {
    const factory = newFactory();
    const first = createProgressStorage({ factory });
    const a = await addLesson(first, 'account');
    await first.resolve('account', { accepted: [a], rejected: [] }, AT);
    const identity = await first.identity();

    const second = createProgressStorage({ factory });
    await addLesson(second, 'account');
    expect((await second.list('account'))[0]?.event.clientSeq).toBe(2);
    expect(await second.identity()).toEqual(identity);
    expect(idsOf(await second.listUnreflected())).toEqual([a]);
  });

  it('ignora registros corrompidos ao listar', async () => {
    const factory = newFactory();
    const storage = createProgressStorage({ factory });
    await addLesson(storage, 'guest');
    await new Promise<void>((resolve, reject) => {
      const open = factory.open(DB_NAME);
      open.onsuccess = () => {
        const tx = open.result.transaction('outbox_guest', 'readwrite');
        tx.objectStore('outbox_guest').put({ event: { eventId: 'lixo' }, lessonXp: 'x' });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      };
    });
    expect(await storage.list('guest')).toHaveLength(1);
  });
});

describe('migração do armazenamento antigo (v1: log único em `events`)', () => {
  /** Cria o banco exatamente como a F1-05 fazia, com dados já gravados. */
  async function seedV1(factory: IDBFactory, ids: string[]): Promise<string> {
    const deviceId = newUuid();
    await new Promise<void>((resolve, reject) => {
      const open = factory.open(DB_NAME, 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore('events', { keyPath: 'event.eventId' });
        open.result.createObjectStore('meta', { keyPath: 'key' });
      };
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction(['events', 'meta'], 'readwrite');
        ids.forEach((id, i) =>
          tx.objectStore('events').put(lessonRecord(id, { deviceId, clientSeq: i + 1 })),
        );
        tx.objectStore('meta').put({ key: 'deviceId', value: deviceId });
        tx.objectStore('meta').put({ key: 'lastSeq', value: ids.length });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      open.onerror = () => reject(open.error);
    });
    return deviceId;
  }

  it('leva todos os eventos para o outbox de convidado, sem perder deviceId nem sequência', async () => {
    const factory = newFactory();
    const ids = [newUuid(), newUuid(), newUuid()];
    const deviceId = await seedV1(factory, ids);

    const storage = createProgressStorage({ factory });
    expect(idsOf(await storage.list('guest'))).toEqual(ids);
    expect(await storage.list('account')).toEqual([]);
    expect((await storage.identity()).deviceId).toBe(deviceId);

    await addLesson(storage, 'guest');
    const seqs = (await storage.list('guest')).map((r) => r.event.clientSeq);
    expect(seqs).toEqual([1, 2, 3, 4]);
  });

  it('remove o store antigo e a migração roda uma vez só', async () => {
    const factory = newFactory();
    await seedV1(factory, [newUuid()]);
    await createProgressStorage({ factory }).list('guest');
    const names = await new Promise<string[]>((resolve, reject) => {
      const open = factory.open(DB_NAME);
      open.onsuccess = () => {
        const list = [...open.result.objectStoreNames];
        open.result.close();
        resolve(list);
      };
      open.onerror = () => reject(open.error);
    });
    expect(names).not.toContain('events');
    expect(names).toEqual(
      expect.arrayContaining(['outbox_guest', 'outbox_account', 'acked', 'quarantine', 'meta']),
    );
    expect(await createProgressStorage({ factory }).counts()).toMatchObject({ guest: 1 });
  });
});

describe('fallback seguro', () => {
  it('sem IndexedDB usa memória', async () => {
    const storage = createProgressStorage({ factory: undefined });
    expect(storage.kind).toBe('memory');
    expect(await addLesson(storage, 'guest')).toBeTruthy();
  });

  it('IndexedDB que falha ao abrir (modo privado) cai para memória, avisa e continua gravando', async () => {
    const broken = {
      open: () => {
        throw new Error('SecurityError');
      },
    } as unknown as IDBFactory;
    const storage = createProgressStorage({ factory: broken });
    let notified = 0;
    storage.subscribe(() => (notified += 1));
    expect(storage.kind).toBe('indexeddb');
    await addLesson(storage, 'guest');
    expect(storage.kind).toBe('memory');
    expect(notified).toBeGreaterThan(0);
    expect(await storage.list('guest')).toHaveLength(1);
  });

  it('com IndexedDB funcional mantém kind=indexeddb', async () => {
    const storage = createProgressStorage({ factory: newFactory() });
    await addLesson(storage, 'guest');
    expect(storage.kind).toBe('indexeddb');
  });
});
