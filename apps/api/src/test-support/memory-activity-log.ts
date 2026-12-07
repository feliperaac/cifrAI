import type { ActivityLog, AuthEventInput, SyncBatchInput } from '../activity/types.js';

/** Fake em memoria do ActivityLog. `failWith` faz toda gravacao rejeitar (teste de fail-open). */
export function createMemoryActivityLog() {
  const authEvents: AuthEventInput[] = [];
  const syncBatches: SyncBatchInput[] = [];
  const state: { failWith: Error | null } = { failWith: null };
  const log: ActivityLog = {
    async recordAuthEvent(e) {
      if (state.failWith) throw state.failWith;
      authEvents.push(e);
    },
    async recordSyncBatch(b) {
      if (state.failWith) throw state.failWith;
      syncBatches.push(b);
    },
  };
  return { log, authEvents, syncBatches, state };
}
