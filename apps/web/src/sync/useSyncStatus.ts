import { useStore } from 'zustand';
import { getSyncRuntime } from './runtime';
import type { SyncStatusState } from './syncEngine';

/** Estado observável do sync para a UI: `idle | syncing | offline | error | session-expired` + contagens. */
export function useSyncStatus(): SyncStatusState {
  return useStore(getSyncRuntime().engine.status);
}
