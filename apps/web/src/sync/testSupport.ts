import type {
  ProgressResponse,
  SyncRequest,
  SyncResponse,
  SyncResult,
  SyncState,
} from '@cifrai/shared';
import type { StoredLessonEvent, StoredRecord } from '../progress/eventStore';
import { newUuid } from '../progress/uuid';
import type { ApiClient } from './apiClient';
import type { ProgressStorage, Scope } from './types';

export function lessonRecord(
  eventId: string,
  meta: { deviceId: string; clientSeq: number },
  over: { lessonId?: string; clientTs?: string; lessonXp?: number } = {},
): StoredLessonEvent {
  return {
    lessonXp: over.lessonXp ?? 20,
    event: {
      eventId,
      type: 'lesson.completed',
      schemaVersion: 1,
      payload: {
        lessonId: over.lessonId ?? 'u01.l01',
        exercisesTotal: 2,
        exercisesCorrect: 2,
        durationSeconds: 30,
      },
      contentVersion: 'dev',
      deviceId: meta.deviceId,
      clientSeq: meta.clientSeq,
      clientTs: over.clientTs ?? '2026-11-15T15:00:00.000Z',
      clientTz: 'America/Rio_Branco',
    },
  };
}

export async function addLesson(
  storage: ProgressStorage,
  scope: Scope,
  over: Parameters<typeof lessonRecord>[2] = {},
): Promise<string> {
  const id = newUuid();
  await storage.append(scope, id, (meta) => lessonRecord(id, meta, over));
  return id;
}

export const syncState = (over: Partial<SyncState> = {}): SyncState => ({
  xpTotal: 0,
  todayXp: 0,
  dailyGoalXp: 20,
  streak: { current: 0, best: 0, lastDate: null },
  reviewDueCount: 0,
  rulesVersion: 1,
  stateVersion: 1,
  progressEpoch: 0,
  ...over,
});

export const snapshotOf = (over: Partial<ProgressResponse> = {}): ProgressResponse => ({
  today: '2026-11-15',
  state: syncState(),
  lessons: [],
  history: [],
  reviewCards: [],
  serverTime: '2026-11-15T15:00:00.000Z',
  ...over,
});

export interface FakeApi extends ApiClient {
  syncCalls: SyncRequest[];
  progressCalls: number;
}

/**
 * Servidor de mentira idempotente: `accepted` na primeira vez e `duplicate` depois.
 * `script` decide o que fazer em cada chamada de `sync` (lançar erro, rejeitar eventos...).
 */
export function fakeApi(
  script: (
    request: SyncRequest,
    call: number,
  ) => Promise<SyncResult[] | undefined> | SyncResult[] | undefined = () => undefined,
  snapshot: () => ProgressResponse = () => snapshotOf(),
): FakeApi {
  const seen = new Set<string>();
  const api: FakeApi = {
    syncCalls: [],
    progressCalls: 0,
    async sync(request) {
      api.syncCalls.push(request);
      const custom = await script(request, api.syncCalls.length);
      const results: SyncResult[] =
        custom ??
        request.events.map((event) => {
          const id = event['eventId'] as string;
          const status = seen.has(id) ? 'duplicate' : 'accepted';
          seen.add(id);
          return { eventId: id, status };
        });
      return {
        results,
        state: syncState({ stateVersion: seen.size + 1 }),
        serverTime: '2026-11-15T15:00:01.000Z',
      } satisfies SyncResponse;
    },
    progress() {
      api.progressCalls += 1;
      return Promise.resolve(snapshot());
    },
    reviewDue: () =>
      Promise.resolve({ cards: [], dueCount: 0, serverTime: '2026-11-15T15:00:00.000Z' }),
    curriculum: () => Promise.resolve(null),
    register: () => Promise.reject(new Error('fakeApi: register não configurado')),
    login: () => Promise.reject(new Error('fakeApi: login não configurado')),
    providers: () => Promise.resolve({ google: null }),
    googleLogin: () => Promise.reject(new Error('fakeApi: googleLogin não configurado')),
    googleComplete: () => Promise.reject(new Error('fakeApi: googleComplete não configurado')),
    logout: () => Promise.resolve(),
    me: () => Promise.reject(new Error('fakeApi: me não configurado')),
    requestDeletion: () => Promise.reject(new Error('fakeApi: requestDeletion não configurado')),
    exportAccount: () => Promise.reject(new Error('fakeApi: exportAccount não configurado')),
    updateProfile: () => Promise.reject(new Error('fakeApi: updateProfile não configurado')),
    cancelDeletion: () => Promise.reject(new Error('fakeApi: cancelDeletion não configurado')),
  };
  return api;
}

export const idsOf = (records: readonly StoredRecord[]): string[] =>
  records.map((r) => r.event.eventId);
