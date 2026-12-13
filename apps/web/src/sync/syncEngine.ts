import {
  SYNC_MAX_BODY_BYTES,
  SYNC_MAX_EVENTS,
  type SyncResponse,
  type SyncState,
} from '@cifrai/shared';
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { StoredRecord } from '../progress/eventStore';
import { ApiError, NetworkError, isAccountBlocked, type ApiClient } from './apiClient';
import { nextRetryDelayMs, RETRY_AFTER_MAX_MS } from './backoff';
import type { SessionMode, SessionStore } from './session';
import { showProgressResetNotice } from './progressNotice';
import { readSnapshot, snapshotEnvelope } from './snapshotCache';
import { PROGRESS_RESET_CODE, type ProgressStorage, type Scope } from './types';

export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error' | 'session-expired';

export type SyncReason =
  'start' | 'online' | 'visible' | 'write' | 'interval' | 'retry' | 'manual' | 'claim';

export interface SyncStatusState {
  status: SyncStatus;
  mode: SessionMode;
  /** Eventos da CONTA ainda não confirmados pelo servidor. */
  pending: number;
  /** Eventos do convidado guardados só neste aparelho. */
  guestLocal: number;
  /** Rejeitados em definitivo (guardados com o motivo, ver `listQuarantine`). */
  quarantined: number;
  lastSyncedAt: string | null;
  /** Próxima tentativa agendada (ms desde a época), se houver. */
  nextRetryAt: number | null;
  persistence: 'indexeddb' | 'memory';
  /** `navigator.storage.persist()`: `null` = ainda não pedido ou sem suporte. */
  persisted: boolean | null;
}

export interface LockResult<T> {
  ran: boolean;
  value?: T;
}
/** Exclusão mútua entre abas. `ran: false` = outra aba já está sincronizando. */
export type SyncLock = <T>(fn: () => Promise<T>) => Promise<LockResult<T>>;

/** Web Locks quando existe; sem ele só vale o lock em memória do engine (o servidor é idempotente). */
export function createWebLock(name = 'cifrai-sync'): SyncLock {
  return async (fn) => {
    const locks = (globalThis.navigator as Navigator | undefined)?.locks as
      LockManager | null | undefined;
    if (!locks || typeof locks.request !== 'function') return { ran: true, value: await fn() };
    let started = false;
    try {
      return await locks.request(name, { ifAvailable: true }, async (lock) => {
        if (lock === null) return { ran: false };
        started = true;
        return { ran: true, value: await fn() };
      });
    } catch (error) {
      // Web Locks indisponível de fato (iframe sandbox, política do WebView): segue sem lock entre abas.
      if (started) throw error;
      return { ran: true, value: await fn() };
    }
  };
}

export interface SyncEngineDeps {
  storage: ProgressStorage;
  api: ApiClient;
  session: SessionStore;
  now?: () => number;
  random?: () => number;
  isOnline?: () => boolean;
  timeZone?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  lock?: SyncLock;
  writeDebounceMs?: number;
  /** Intervalo mínimo entre `GET /v1/progress` de rotina (sem evento novo). */
  refreshMinIntervalMs?: number;
}

export interface ClaimResult {
  /** Eventos do convidado que ainda não saíram do aparelho (0 = claim completo). */
  remaining: number;
  status: SyncStatus;
}

export interface SyncEngine {
  status: StoreApi<SyncStatusState>;
  run(reason: SyncReason): Promise<void>;
  /** Debounce após gravar um evento. */
  scheduleAfterWrite(): void;
  noteOffline(): void;
  /**
   * Ponto de extensão da F1-24: depois de `session.signIn`, envia o outbox do convidado com
   * `guestClaim` e, quando todos forem aceitos/duplicados/rejeitados, esvazia o outbox de convidado.
   * Só envia o convidado quando chamado explicitamente (ADR-0002 item 7).
   */
  claimGuest(): Promise<ClaimResult>;
  setPersisted(value: boolean | null): void;
  refreshCounts(): Promise<void>;
  dispose(): void;
}

const utf8Bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
/** Folga para o envelope do lote (deviceId, sentAt, guestClaim, vírgulas). */
const ENVELOPE_MARGIN_BYTES = 1024;

/** Até 100 eventos e 256 KB por requisição (ADR-0002 item 5). */
export function takeBatch(
  records: readonly StoredRecord[],
  maxEvents: number = SYNC_MAX_EVENTS,
  maxBytes: number = SYNC_MAX_BODY_BYTES - ENVELOPE_MARGIN_BYTES,
): StoredRecord[] {
  const batch: StoredRecord[] = [];
  let bytes = 0;
  for (const record of records) {
    const size = utf8Bytes(record.event) + 1;
    if (batch.length >= Math.min(maxEvents, SYNC_MAX_EVENTS)) break;
    if (batch.length > 0 && bytes + size > maxBytes) break;
    batch.push(record);
    bytes += size;
  }
  return batch;
}

export function createSyncEngine(deps: SyncEngineDeps): SyncEngine {
  const { storage, api, session } = deps;
  const now = deps.now ?? (() => Date.now());
  const random = deps.random ?? (() => Math.random());
  const isOnline = deps.isOnline ?? (() => globalThis.navigator?.onLine !== false);
  const timeZone = deps.timeZone ?? (() => 'UTC');
  const setTimer = deps.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h) => globalThis.clearTimeout(h as number));
  const lock = deps.lock ?? createWebLock();
  const writeDebounceMs = deps.writeDebounceMs ?? 1_500;
  const refreshMinIntervalMs = deps.refreshMinIntervalMs ?? 60_000;
  const iso = () => new Date(now()).toISOString();

  const status = createStore<SyncStatusState>()(() => ({
    status: 'idle',
    mode: session.getState().mode,
    pending: 0,
    guestLocal: 0,
    quarantined: 0,
    lastSyncedAt: null,
    nextRetryAt: null,
    persistence: storage.kind,
    persisted: null,
  }));
  const patch = (partial: Partial<SyncStatusState>) => status.setState(partial);

  let inflight: Promise<void> | null = null;
  let rerun = false;
  let claimRequested = false;
  let attempt = 0;
  let backoffUntil = 0;
  let retryAfterUntil = 0;
  let lastRefreshAt = 0;
  let retryTimer: unknown = null;
  let writeTimer: unknown = null;

  async function refreshCounts(): Promise<void> {
    try {
      const counts = await storage.counts();
      patch({
        pending: counts.account,
        guestLocal: counts.guest,
        quarantined: counts.quarantined,
        persistence: storage.kind,
        mode: session.getState().mode,
      });
    } catch {
      patch({ persistence: storage.kind });
    }
  }

  function clearRetry(): void {
    if (retryTimer !== null) clearTimer(retryTimer);
    retryTimer = null;
    patch({ nextRetryAt: null });
  }

  function schedule(ms: number): void {
    if (retryTimer !== null) clearTimer(retryTimer);
    patch({ nextRetryAt: now() + ms });
    retryTimer = setTimer(() => {
      retryTimer = null;
      void run('retry');
    }, ms);
  }

  async function drain(
    scope: Scope,
    guestId?: string,
  ): Promise<{ lastState: SyncState | null; acked: number; resetSeen: boolean }> {
    let lastState: SyncState | null = null;
    let acked = 0;
    let resetSeen = false;
    let maxEvents = SYNC_MAX_EVENTS;
    for (;;) {
      const records = await storage.list(scope);
      if (records.length === 0) break;
      const batch = takeBatch(records, maxEvents);
      const { deviceId } = await storage.identity();
      // Época que este aparelho conhece (cache do último GET /v1/progress); sem cache, o servidor decide só pelo tempo.
      const progressEpoch = (await readSnapshot(storage))?.state.progressEpoch;
      let response: SyncResponse;
      try {
        response = await api.sync({
          deviceId,
          sentAt: iso(),
          ...(progressEpoch === undefined ? {} : { progressEpoch }),
          ...(guestId === undefined ? {} : { guestClaim: { guestId } }),
          events: batch.map((record) => record.event),
        });
      } catch (error) {
        // Corpo grande demais para algum proxy: reduz o lote e tenta de novo (não é erro do evento).
        if (error instanceof ApiError && error.status === 413 && batch.length > 1) {
          maxEvents = Math.max(1, Math.floor(batch.length / 2));
          continue;
        }
        throw error;
      }

      const results = new Map(response.results.map((result) => [result.eventId, result]));
      const accepted: string[] = [];
      const rejected: { eventId: string; code: string }[] = [];
      let unanswered = 0;
      for (const { event } of batch) {
        const result = results.get(event.eventId);
        if (result === undefined) unanswered += 1;
        else if (result.status === 'rejected') {
          if (result.code === PROGRESS_RESET_CODE) resetSeen = true;
          rejected.push({ eventId: event.eventId, code: result.code ?? 'REJECTED' });
        } else accepted.push(event.eventId);
      }
      await storage.resolve(scope, { accepted, rejected }, iso());
      acked += accepted.length;
      lastState = response.state;
      // Servidor que não responde por evento: não repete em laço apertado nem apaga o que não foi confirmado.
      if (unanswered > 0) throw new ApiError(200, 'BAD_RESPONSE', 'Resultados incompletos.');
    }
    return { lastState, acked, resetSeen };
  }

  async function refreshSnapshot(
    lastState: SyncState | null,
    acked: number,
    reason: SyncReason,
  ): Promise<void> {
    const cached = await readSnapshot(storage);
    const unreflected = (await storage.listUnreflected()).length > 0;
    // Duplicados/aceitos mudam o que o servidor sabe; sem confirmar com o servidor a estimativa dobraria.
    const stale =
      cached === null ||
      acked > 0 ||
      unreflected ||
      (lastState !== null && lastState.stateVersion !== cached.state.stateVersion);
    const routine =
      reason !== 'write' &&
      reason !== 'interval' &&
      reason !== 'retry' &&
      now() - lastRefreshAt >= refreshMinIntervalMs;
    if (!stale && !routine) return;
    // Capturado ANTES do GET: confirmados depois disso continuam por cima do snapshot.
    const covers = await storage.currentAckSeq();
    const snapshot = await api.progress({ tz: timeZone() });
    await storage.applySnapshot(snapshotEnvelope(snapshot, covers), covers);
    lastRefreshAt = now();
  }

  async function fail(error: unknown): Promise<void> {
    if ((error instanceof ApiError && error.status === 401) || isAccountBlocked(error)) {
      clearRetry();
      await session.getState().markExpired();
      patch({ status: 'session-expired', mode: 'expired' });
      return;
    }
    if (error instanceof NetworkError && !isOnline()) {
      patch({ status: 'offline' });
      return; // o evento `online` retoma; não há o que agendar
    }
    attempt += 1;
    const retryAfter = error instanceof ApiError ? error.retryAfterMs : null;
    const delay = nextRetryDelayMs(attempt, retryAfter, random);
    backoffUntil = now() + delay;
    if (retryAfter !== null) retryAfterUntil = now() + Math.min(retryAfter, RETRY_AFTER_MAX_MS);
    schedule(delay);
    patch({ status: 'error' });
  }

  /** Um ciclo completo. Devolve `true` se vale outra rodada (evento novo chegou durante o envio). */
  async function pass(reason: SyncReason): Promise<boolean> {
    const { mode } = session.getState();
    await refreshCounts();
    if (mode === 'guest') {
      patch({ status: 'idle' });
      return false;
    }
    if (mode === 'expired') {
      patch({ status: 'session-expired' });
      return false;
    }
    if (!isOnline()) {
      patch({ status: 'offline' });
      return false;
    }
    const t = now();
    // `online` zera só a espera exponencial; o `Retry-After` do servidor sempre vale.
    const blockedUntil =
      reason === 'online' ? retryAfterUntil : Math.max(retryAfterUntil, backoffUntil);
    if (t < blockedUntil) {
      schedule(blockedUntil - t);
      return false;
    }

    patch({ status: 'syncing' });
    try {
      let acked = 0;
      let lastState: SyncState | null = null;
      let resetSeen = false;
      if (claimRequested) {
        const { guestId } = await storage.identity();
        const claimed = await drain('guest', guestId);
        acked += claimed.acked;
        resetSeen ||= claimed.resetSeen;
        lastState = claimed.lastState ?? lastState;
        if ((await storage.counts()).guest === 0) claimRequested = false;
      }
      const sent = await drain('account');
      acked += sent.acked;
      resetSeen ||= sent.resetSeen;
      lastState = sent.lastState ?? lastState;
      // ADR-0007: so depois de o servidor confirmar o reset (e guardar os eventos como orfaos) o cache e descartado;
      // sem cache o refreshSnapshot abaixo baixa o estado novo. A UI de aviso e da F1-26.8.
      if (resetSeen) {
        await storage.resetAccountProgress();
        showProgressResetNotice();
      }
      await refreshSnapshot(lastState, acked, reason);
      attempt = 0;
      backoffUntil = 0;
      retryAfterUntil = 0;
      clearRetry();
      await refreshCounts();
      patch({ status: 'idle', lastSyncedAt: iso() });
      return rerun;
    } catch (error) {
      await fail(error);
      await refreshCounts();
      return false;
    }
  }

  function run(reason: SyncReason): Promise<void> {
    if (inflight !== null) {
      rerun = true;
      return inflight;
    }
    inflight = (async () => {
      try {
        const result = await lock(async () => {
          let again = true;
          while (again) {
            rerun = false;
            again = await pass(reason);
          }
        });
        // Outra aba sincroniza: ela avisa por BroadcastChannel; só atualiza contadores.
        if (!result.ran) await refreshCounts();
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  let lastMode = session.getState().mode;
  const stopSession = session.subscribe((state) => {
    patch({ mode: state.mode });
    if (state.mode !== lastMode) {
      const previous = lastMode;
      lastMode = state.mode;
      if (state.mode === 'account' && previous !== 'account') void run('start');
      else void refreshCounts();
    }
  });
  const stopStorage = storage.subscribe(() => void refreshCounts());

  return {
    status,
    run,
    scheduleAfterWrite() {
      if (writeTimer !== null) clearTimer(writeTimer);
      writeTimer = setTimer(() => {
        writeTimer = null;
        void run('write');
      }, writeDebounceMs);
    },
    noteOffline() {
      if (session.getState().mode === 'account') patch({ status: 'offline' });
    },
    async claimGuest() {
      claimRequested = true;
      await run('claim');
      const { guest } = await storage.counts();
      return { remaining: guest, status: status.getState().status };
    },
    setPersisted: (persisted) => patch({ persisted }),
    refreshCounts,
    dispose() {
      stopSession();
      stopStorage();
      if (retryTimer !== null) clearTimer(retryTimer);
      if (writeTimer !== null) clearTimer(writeTimer);
    },
  };
}
