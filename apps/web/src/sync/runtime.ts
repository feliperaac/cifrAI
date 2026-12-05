import { createApiClient, type ApiClient } from './apiClient';
import { requestPersistentStorage } from './persist';
import { createSessionStore, type SessionStore } from './session';
import { createProgressStorage } from './storage';
import { createSyncEngine, type SyncEngine, type SyncEngineDeps } from './syncEngine';
import { startSyncTriggers } from './triggers';
import type { ProgressStorage } from './types';

export interface SyncRuntime {
  storage: ProgressStorage;
  api: ApiClient;
  session: SessionStore;
  engine: SyncEngine;
}

let tokenProvider: (() => string | null) | null = null;
/** APK/Capacitor (F4): o token opaco vem do armazenamento seguro, nunca de `localStorage` (ADR-0004). */
export function setAuthTokenProvider(provider: (() => string | null) | null): void {
  tokenProvider = provider;
}

export interface RuntimeOverrides {
  storage?: ProgressStorage;
  api?: ApiClient;
  engine?: Partial<Omit<SyncEngineDeps, 'storage' | 'api' | 'session'>>;
}

export function createSyncRuntime(overrides: RuntimeOverrides = {}): SyncRuntime {
  const storage =
    overrides.storage ??
    createProgressStorage({
      factory: (globalThis as { indexedDB?: IDBFactory }).indexedDB,
      broadcast: true,
    });
  const api = overrides.api ?? createApiClient({ getToken: () => tokenProvider?.() ?? null });
  const session = createSessionStore(storage);
  const engine = createSyncEngine({ storage, api, session, ...overrides.engine });
  return { storage, api, session, engine };
}

let runtime: SyncRuntime | null = null;
let stopTriggers: (() => void) | null = null;
let persistAsked = false;

export function getSyncRuntime(): SyncRuntime {
  runtime ??= createSyncRuntime();
  return runtime;
}

/** Troca o runtime (testes). Desliga gatilhos e timers do anterior. */
export function configureSyncRuntime(overrides: RuntimeOverrides = {}): SyncRuntime {
  stopTriggers?.();
  stopTriggers = null;
  runtime?.engine.dispose();
  persistAsked = false;
  runtime = createSyncRuntime(overrides);
  return runtime;
}

/** Chamar uma vez ao montar o app: lê a sessão persistida e liga os gatilhos (online, visível, intervalo). */
export async function startSync(): Promise<void> {
  const { session, engine } = getSyncRuntime();
  await session.getState().load();
  await engine.refreshCounts();
  stopTriggers?.();
  stopTriggers = startSyncTriggers(engine);
}

/** Todo evento gravado passa por aqui: agenda o sync (debounce) e, na primeira vez, pede `persist()`. */
export function noteLocalWrite(): void {
  const { engine } = getSyncRuntime();
  engine.scheduleAfterWrite();
  if (persistAsked) return;
  persistAsked = true;
  void requestPersistentStorage().then((granted) => engine.setPersisted(granted));
}

export type ClearAccountResult = { ok: true } | { ok: false; pending: number };

/**
 * Logout (F1-24): apaga outbox da conta, confirmados, quarentena, snapshot e sessão. Com eventos ainda
 * não enviados NÃO apaga (ADR-0002 item 7) e devolve `pending` para o app pedir confirmação;
 * `discardPending: true` é a confirmação explícita.
 */
export async function clearAccountData(
  options: { discardPending?: boolean } = {},
): Promise<ClearAccountResult> {
  const { storage, session, engine } = getSyncRuntime();
  const { account } = await storage.counts();
  if (account > 0 && options.discardPending !== true) return { ok: false, pending: account };
  await session.getState().reset();
  await engine.refreshCounts();
  return { ok: true };
}

/** Logout completo: além de `clearAccountData`, apaga o convidado e gera `guestId` e `deviceId` novos. */
export async function startFreshGuest(): Promise<void> {
  const { storage, session, engine } = getSyncRuntime();
  await storage.wipeAll();
  session.setState({ mode: 'guest', userId: null });
  await engine.refreshCounts();
}

/** "Descartar" no prompt de claim: o progresso do aparelho não vai para a conta. */
export async function discardGuestProgress(): Promise<void> {
  const { storage, engine } = getSyncRuntime();
  await storage.discardGuest();
  await engine.refreshCounts();
}
