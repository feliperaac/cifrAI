import { bySeq } from '../progress/eventStore';
import { newUuid } from '../progress/uuid';
import { createIndexedDbStorage } from './idbStorage';
import {
  ACK_RETENTION,
  type Identity,
  type ProgressStorage,
  type QuarantinedEvent,
  type AckedEntry,
  type RawProgressStorage,
  type Scope,
  PROGRESS_RESET_CODE,
} from './types';
import type { StoredRecord } from '../progress/eventStore';

export * from './types';

export function createMemoryRawStorage(): RawProgressStorage {
  const outbox: Record<Scope, Map<string, StoredRecord>> = {
    guest: new Map(),
    account: new Map(),
  };
  const acked = new Map<string, AckedEntry>();
  const quarantine = new Map<string, QuarantinedEvent>();
  const meta = new Map<string, unknown>();
  let deviceId: string | undefined;
  let guestId: string | undefined;
  let lastSeq = 0;
  let ackSeq = 0;

  const ensureIdentity = (): Identity => {
    deviceId ??= newUuid();
    guestId ??= newUuid();
    return { deviceId, guestId };
  };

  return {
    kind: 'memory',
    identity: () => Promise.resolve(ensureIdentity()),
    // async: um erro no `build` vira rejeição, como no IndexedDB, e nada é gravado.
    append(scope, eventId, build) {
      if (outbox[scope].has(eventId) || acked.has(eventId)) return Promise.resolve('duplicate');
      const identity = ensureIdentity();
      try {
        const record = build({ deviceId: identity.deviceId, clientSeq: lastSeq + 1 });
        lastSeq += 1;
        outbox[scope].set(eventId, record);
        return Promise.resolve('added');
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error('append failed'));
      }
    },
    list: (scope) => Promise.resolve([...outbox[scope].values()].sort(bySeq)),
    listUnreflected: () =>
      Promise.resolve(
        [...acked.values()]
          .filter((a) => a.record !== null)
          .sort((a, b) => a.ackSeq - b.ackSeq)
          .map((a) => a.record as StoredRecord),
      ),
    resolve(scope, resolution, at) {
      for (const eventId of resolution.accepted) {
        const record = outbox[scope].get(eventId);
        if (record === undefined) continue;
        outbox[scope].delete(eventId);
        ackSeq += 1;
        acked.set(eventId, { eventId, ackSeq, record });
      }
      for (const { eventId, code } of resolution.rejected) {
        const record = outbox[scope].get(eventId);
        if (record === undefined) continue;
        outbox[scope].delete(eventId);
        quarantine.set(eventId, { eventId, scope, code, at, record });
      }
      return Promise.resolve();
    },
    listQuarantine: () =>
      Promise.resolve([...quarantine.values()].sort((a, b) => a.at.localeCompare(b.at))),
    counts: () =>
      Promise.resolve({
        guest: outbox.guest.size,
        account: outbox.account.size,
        quarantined: quarantine.size,
      }),
    currentAckSeq: () => Promise.resolve(ackSeq),
    readMeta: (key) => Promise.resolve(meta.get(key)),
    writeMeta(key, value) {
      meta.set(key, value);
      return Promise.resolve();
    },
    applySnapshot(snapshot, coversAckSeq) {
      meta.set('snapshot', snapshot);
      for (const entry of acked.values()) {
        if (entry.ackSeq <= coversAckSeq) acked.set(entry.eventId, { ...entry, record: null });
      }
      const overflow = [...acked.values()]
        .sort((a, b) => a.ackSeq - b.ackSeq)
        .slice(0, Math.max(0, acked.size - ACK_RETENTION));
      for (const entry of overflow) if (entry.record === null) acked.delete(entry.eventId);
      return Promise.resolve();
    },
    resetAccountProgress() {
      acked.clear();
      for (const [id, q] of quarantine) {
        if (q.scope === 'account' && q.code === PROGRESS_RESET_CODE) quarantine.delete(id);
      }
      meta.delete('snapshot');
      return Promise.resolve();
    },
    wipeAccount() {
      outbox.account.clear();
      acked.clear();
      for (const [id, q] of quarantine) if (q.scope === 'account') quarantine.delete(id);
      meta.delete('snapshot');
      meta.delete('session');
      return Promise.resolve();
    },
    discardGuest() {
      outbox.guest.clear();
      return Promise.resolve();
    },
    wipeAll() {
      outbox.guest.clear();
      outbox.account.clear();
      acked.clear();
      quarantine.clear();
      meta.clear();
      deviceId = undefined;
      guestId = undefined;
      lastSeq = 0;
      ackSeq = 0;
      return Promise.resolve();
    },
  };
}

const CHANNEL_NAME = 'cifrai-progress';

export interface CreateStorageOptions {
  /** `undefined` => memória. Em produção: `globalThis.indexedDB`. */
  factory?: IDBFactory | undefined;
  /** Avisa outras abas de mudanças (BroadcastChannel). Desligado nos testes. */
  broadcast?: boolean;
}

/**
 * IndexedDB quando disponível; qualquer falha (modo privado antigo, cota, WebView sem suporte) troca
 * para memória e `kind` passa a refletir isso (a UI avisa que os pontos não persistem, sem tela nova).
 */
export function createProgressStorage(options: CreateStorageOptions = {}): ProgressStorage {
  let current: RawProgressStorage =
    options.factory === undefined
      ? createMemoryRawStorage()
      : createIndexedDbStorage(options.factory);
  const listeners = new Set<() => void>();
  const emitLocal = () => listeners.forEach((l) => l());

  const channel =
    options.broadcast === true && typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel(CHANNEL_NAME)
      : null;
  if (channel !== null) channel.onmessage = emitLocal;
  const emit = () => {
    emitLocal();
    channel?.postMessage('changed');
  };

  const guarded = async <T>(op: (raw: RawProgressStorage) => Promise<T>, mutates: boolean) => {
    let result: T;
    try {
      result = await op(current);
    } catch (error) {
      if (current.kind === 'memory') throw error;
      current = createMemoryRawStorage();
      result = await op(current);
      emit();
    }
    if (mutates) emit();
    return result;
  };

  return {
    get kind() {
      return current.kind;
    },
    identity: () => guarded((s) => s.identity(), false),
    append: async (scope, eventId, build) => {
      const status = await guarded((s) => s.append(scope, eventId, build), false);
      if (status === 'added') emit();
      return status;
    },
    list: (scope) => guarded((s) => s.list(scope), false),
    listUnreflected: () => guarded((s) => s.listUnreflected(), false),
    resolve: (scope, resolution, at) => guarded((s) => s.resolve(scope, resolution, at), true),
    listQuarantine: () => guarded((s) => s.listQuarantine(), false),
    counts: () => guarded((s) => s.counts(), false),
    currentAckSeq: () => guarded((s) => s.currentAckSeq(), false),
    readMeta: (key) => guarded((s) => s.readMeta(key), false),
    writeMeta: (key, value) => guarded((s) => s.writeMeta(key, value), true),
    applySnapshot: (snapshot, covers) => guarded((s) => s.applySnapshot(snapshot, covers), true),
    resetAccountProgress: () => guarded((s) => s.resetAccountProgress(), true),
    wipeAccount: () => guarded((s) => s.wipeAccount(), true),
    discardGuest: () => guarded((s) => s.discardGuest(), true),
    wipeAll: () => guarded((s) => s.wipeAll(), true),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Armazenamento em memória com a mesma interface (testes e fallback). */
export const createMemoryStorage = (): ProgressStorage => createProgressStorage();
