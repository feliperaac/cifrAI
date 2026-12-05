import type { AuthUser } from '@cifrai/shared';
import { configureProgress } from '../progress/progressStore';
import { fakeApi, type FakeApi } from '../sync/testSupport';
import { configureSyncRuntime, type SyncRuntime } from '../sync/runtime';
import { createMemoryStorage } from '../sync/storage';
import { accountStore } from './accountStore';

export const USER_ID = '0b1c2d3e-4f50-4162-8374-95a6b7c8d9e0';

export const authUser = (over: Partial<AuthUser> = {}): AuthUser => ({
  id: USER_ID,
  email: 'ana@example.invalid',
  displayName: 'Ana',
  timezone: 'America/Rio_Branco',
  locale: 'pt-BR',
  leftHanded: false,
  createdAt: '2026-11-15T15:00:00.000Z',
  ...over,
});

export function setupRuntime(over: Partial<FakeApi> = {}): { rt: SyncRuntime; api: FakeApi } {
  const api = Object.assign(fakeApi(), over);
  const rt = configureSyncRuntime({
    storage: createMemoryStorage(),
    api,
    engine: { lock: async (fn) => ({ ran: true, value: await fn() }), isOnline: () => true },
  });
  configureProgress({ storage: rt.storage });
  accountStore.setState({ phase: 'unknown', user: null });
  return { rt, api };
}
