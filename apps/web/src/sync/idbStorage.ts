import { bySeq, parseRecord, type StoredRecord } from '../progress/eventStore';
import { newUuid } from '../progress/uuid';
import {
  ACK_RETENTION,
  type AckedEntry,
  type Identity,
  type QuarantinedEvent,
  PROGRESS_RESET_CODE,
  type RawProgressStorage,
  type Scope,
} from './types';

export const DB_NAME = 'cifrai';
/** v1: stores `events` e `meta` (log único, F1-05). v2: outbox de convidado e de conta, confirmados, quarentena. */
export const DB_VERSION = 2;

const LEGACY_EVENTS = 'events';
const META = 'meta';
const OUTBOX: Record<Scope, string> = { guest: 'outbox_guest', account: 'outbox_account' };
const ACKED = 'acked';
const QUARANTINE = 'quarantine';

const request = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(DB_NAME, DB_VERSION);
    open.onupgradeneeded = (event) => {
      const db = open.result;
      const upgrade = open.transaction;
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
      for (const name of Object.values(OUTBOX)) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'event.eventId' });
        }
      }
      if (!db.objectStoreNames.contains(ACKED)) db.createObjectStore(ACKED, { keyPath: 'eventId' });
      if (!db.objectStoreNames.contains(QUARANTINE)) {
        db.createObjectStore(QUARANTINE, { keyPath: 'eventId' });
      }
      // Migração v1 -> v2: o log único vira o outbox de convidado (ainda não havia conta nem envio).
      // Cópia e remoção na MESMA transação de upgrade: se algo falhar, nada muda e o v1 continua intacto.
      if (event.oldVersion >= 1 && db.objectStoreNames.contains(LEGACY_EVENTS) && upgrade) {
        const read = upgrade.objectStore(LEGACY_EVENTS).getAll();
        read.onsuccess = () => {
          const guest = upgrade.objectStore(OUTBOX.guest);
          for (const row of read.result as unknown[]) guest.put(row);
          db.deleteObjectStore(LEGACY_EVENTS);
        };
      }
    };
    open.onsuccess = () => {
      const opened = open.result;
      // Uma versão futura do app não fica bloqueada por esta aba.
      opened.onversionchange = () => opened.close();
      resolve(opened);
    };
    open.onerror = () => reject(open.error ?? new Error('IndexedDB open failed'));
    open.onblocked = () => reject(new Error('IndexedDB open blocked'));
  });
}

/** Roda `work` numa transação; qualquer erro aborta tudo (nada fica pela metade). */
function run<T>(
  db: IDBDatabase,
  names: string[],
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(names, mode);
    let result: T;
    let failure: unknown;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(failure ?? tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(failure ?? tx.error ?? new Error('IndexedDB transaction aborted'));
    work(tx).then(
      (value) => {
        result = value;
      },
      (error: unknown) => {
        failure = error instanceof Error ? error : new Error('IndexedDB operation failed');
        try {
          tx.abort();
        } catch {
          // já abortada
        }
      },
    );
  });
}

const readMetaValue = async (tx: IDBTransaction, key: string): Promise<unknown> => {
  const row = (await request(tx.objectStore(META).get(key))) as { value: unknown } | undefined;
  return row?.value;
};
const putMeta = (tx: IDBTransaction, key: string, value: unknown): void => {
  tx.objectStore(META).put({ key, value });
};

async function ensureId(tx: IDBTransaction, key: 'deviceId' | 'guestId'): Promise<string> {
  const stored = await readMetaValue(tx, key);
  if (typeof stored === 'string') return stored;
  const id = newUuid();
  putMeta(tx, key, id);
  return id;
}

const asNumber = (value: unknown): number => (typeof value === 'number' ? value : 0);

export function createIndexedDbStorage(factory: IDBFactory): RawProgressStorage {
  let db: Promise<IDBDatabase> | undefined;
  const database = () => (db ??= openDatabase(factory));
  const tx = async <T>(
    names: string[],
    mode: IDBTransactionMode,
    work: (t: IDBTransaction) => Promise<T>,
  ) => run(await database(), names, mode, work);

  return {
    kind: 'indexeddb',

    identity: () =>
      tx([META], 'readwrite', async (t): Promise<Identity> => ({
        deviceId: await ensureId(t, 'deviceId'),
        guestId: await ensureId(t, 'guestId'),
      })),

    append: (scope, eventId, build) =>
      tx([OUTBOX[scope], ACKED, META], 'readwrite', async (t) => {
        const inOutbox = await request(t.objectStore(OUTBOX[scope]).getKey(eventId));
        const inAcked = await request(t.objectStore(ACKED).getKey(eventId));
        if (inOutbox !== undefined || inAcked !== undefined) return 'duplicate' as const;
        const deviceId = await ensureId(t, 'deviceId');
        const clientSeq = asNumber(await readMetaValue(t, 'lastSeq')) + 1;
        const record = build({ deviceId, clientSeq });
        putMeta(t, 'lastSeq', clientSeq);
        t.objectStore(OUTBOX[scope]).put(record);
        return 'added' as const;
      }),

    list: (scope) =>
      tx([OUTBOX[scope]], 'readonly', async (t) => {
        const all = (await request(t.objectStore(OUTBOX[scope]).getAll())) as unknown[];
        return all.flatMap((raw) => parseRecord(raw) ?? []).sort(bySeq);
      }),

    listUnreflected: () =>
      tx([ACKED], 'readonly', async (t) => {
        const all = (await request(t.objectStore(ACKED).getAll())) as AckedEntry[];
        return all
          .filter((entry) => entry.record !== null)
          .sort((a, b) => a.ackSeq - b.ackSeq)
          .flatMap((entry) => parseRecord(entry.record) ?? []);
      }),

    resolve: (scope, resolution, at) =>
      tx([OUTBOX[scope], ACKED, QUARANTINE, META], 'readwrite', async (t) => {
        const outbox = t.objectStore(OUTBOX[scope]);
        let ackSeq = asNumber(await readMetaValue(t, 'ackSeq'));
        for (const eventId of resolution.accepted) {
          const record = (await request(outbox.get(eventId))) as StoredRecord | undefined;
          if (record === undefined) continue;
          outbox.delete(eventId);
          ackSeq += 1;
          t.objectStore(ACKED).put({ eventId, ackSeq, record } satisfies AckedEntry);
        }
        for (const { eventId, code } of resolution.rejected) {
          const record = (await request(outbox.get(eventId))) as StoredRecord | undefined;
          if (record === undefined) continue;
          outbox.delete(eventId);
          t.objectStore(QUARANTINE).put({
            eventId,
            scope,
            code,
            at,
            record,
          } satisfies QuarantinedEvent);
        }
        putMeta(t, 'ackSeq', ackSeq);
      }),

    listQuarantine: () =>
      tx([QUARANTINE], 'readonly', async (t) => {
        const all = (await request(t.objectStore(QUARANTINE).getAll())) as QuarantinedEvent[];
        return all.sort((a, b) => a.at.localeCompare(b.at));
      }),

    counts: () =>
      tx([OUTBOX.guest, OUTBOX.account, QUARANTINE], 'readonly', async (t) => ({
        guest: await request(t.objectStore(OUTBOX.guest).count()),
        account: await request(t.objectStore(OUTBOX.account).count()),
        quarantined: await request(t.objectStore(QUARANTINE).count()),
      })),

    currentAckSeq: () =>
      tx([META], 'readonly', async (t) => asNumber(await readMetaValue(t, 'ackSeq'))),

    readMeta: (key) => tx([META], 'readonly', (t) => readMetaValue(t, key)),

    writeMeta: (key, value) =>
      tx([META], 'readwrite', (t) => {
        putMeta(t, key, value);
        return Promise.resolve();
      }),

    applySnapshot: (snapshot, coversAckSeq) =>
      tx([META, ACKED], 'readwrite', async (t) => {
        putMeta(t, 'snapshot', snapshot);
        const acked = t.objectStore(ACKED);
        const all = (await request(acked.getAll())) as AckedEntry[];
        for (const entry of all) {
          if (entry.ackSeq <= coversAckSeq && entry.record !== null) {
            acked.put({ ...entry, record: null });
          }
        }
        const overflow = all
          .sort((a, b) => a.ackSeq - b.ackSeq)
          .slice(0, Math.max(0, all.length - ACK_RETENTION));
        for (const entry of overflow) {
          if (entry.ackSeq <= coversAckSeq) acked.delete(entry.eventId);
        }
      }),

    resetAccountProgress: () =>
      tx([ACKED, QUARANTINE, META], 'readwrite', async (t) => {
        t.objectStore(ACKED).clear();
        const quarantine = t.objectStore(QUARANTINE);
        const all = (await request(quarantine.getAll())) as QuarantinedEvent[];
        for (const entry of all) {
          if (entry.scope === 'account' && entry.code === PROGRESS_RESET_CODE) {
            quarantine.delete(entry.eventId);
          }
        }
        t.objectStore(META).delete('snapshot');
      }),

    wipeAccount: () =>
      tx([OUTBOX.account, ACKED, QUARANTINE, META], 'readwrite', async (t) => {
        t.objectStore(OUTBOX.account).clear();
        t.objectStore(ACKED).clear();
        const quarantine = t.objectStore(QUARANTINE);
        const all = (await request(quarantine.getAll())) as QuarantinedEvent[];
        for (const entry of all) if (entry.scope === 'account') quarantine.delete(entry.eventId);
        const meta = t.objectStore(META);
        meta.delete('snapshot');
        meta.delete('session');
      }),

    discardGuest: () =>
      tx([OUTBOX.guest], 'readwrite', (t) => {
        t.objectStore(OUTBOX.guest).clear();
        return Promise.resolve();
      }),

    wipeAll: () =>
      tx([OUTBOX.guest, OUTBOX.account, ACKED, QUARANTINE, META], 'readwrite', (t) => {
        for (const name of [OUTBOX.guest, OUTBOX.account, ACKED, QUARANTINE, META]) {
          t.objectStore(name).clear();
        }
        return Promise.resolve();
      }),
  };
}
