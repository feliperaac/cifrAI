import {
  DailyGoalSetEventSchema,
  isKnownReviewCardId,
  LessonCompletedEventSchema,
  ReviewGradedEventSchema,
  type DailyGoalXp,
  type XpLedger,
  type XpReason,
} from '@cifrai/shared';
import { create } from 'zustand';
import { CONTENT_VERSION, DISPLAY_TIME_ZONE } from '../config';
import { noteLocalWrite, getSyncRuntime } from '../sync/runtime';
import { scopeOf } from '../sync/session';
import { readSnapshot } from '../sync/snapshotCache';
import type { ProgressStorage, Scope } from '../sync/types';
import { reconcileSummary } from './reconcile';
import { EMPTY_SUMMARY, summarize, type ProgressSummary } from './summary';
import { newUuid } from './uuid';

export interface LessonCompletion {
  /** Gerado uma vez por execução da lição: é a chave de idempotência. */
  eventId: string;
  lesson: { id: string; xp: number };
  exercisesTotal: number;
  exercisesCorrect: number;
  durationSeconds: number;
}

export interface CompletionOutcome {
  status: 'added' | 'duplicate' | 'error';
  /** XP estimado para ESTA conclusão (0 em erro). */
  awardedXp: number;
  reason: XpReason | null;
  totalXp: number;
}

export interface ProgressDeps {
  storage: ProgressStorage;
  /** Onde gravar e de onde ler: convidado até haver conta (ver `sync/session.ts`). */
  scope: () => Scope;
  now: () => Date;
  timeZone: () => string;
  /** Chamado após cada evento gravado (agenda o sync). */
  onWrite?: () => void;
}

export function deviceTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone.includes('/') || zone === 'UTC' ? zone : DISPLAY_TIME_ZONE;
  } catch {
    return DISPLAY_TIME_ZONE;
  }
}

export interface ProgressState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  persistence: ProgressStorage['kind'];
  summary: ProgressSummary;
  load: () => Promise<void>;
  /** Grava `daily_goal.set` (vale a partir de hoje). Devolve false se não foi possível gravar. */
  setDailyGoal: (goalXp: DailyGoalXp) => Promise<boolean>;
  recordLessonCompleted: (completion: LessonCompletion) => Promise<CompletionOutcome>;
  /**
   * Grava `review.graded` (nota 0 a 5) de um cartão `chord.<id>`. Ponto de emissão para a revisão
   * espaçada (F1-15): o web ainda não tem tela de revisão. Devolve false se o cartão for desconhecido.
   */
  recordReviewGraded: (review: { cardId: string; grade: number }) => Promise<boolean>;
  /** Recalcula o resumo a partir do armazenamento (após sync, logout, outra aba). */
  refresh: () => Promise<void>;
}

/** Fábrica separada do hook padrão para os testes injetarem repositório e relógio. */
export function createProgressStore(deps: ProgressDeps) {
  let loading: Promise<void> | null = null;
  let subscribed = false;

  /** Convidado: estimativa pelo log local. Conta: estado do servidor + o que ainda não foi confirmado. */
  async function readView(): Promise<{ summary: ProgressSummary; ledger: XpLedger }> {
    const now = deps.now();
    const timeZone = deps.timeZone();
    if (deps.scope() === 'guest') return summarize(await deps.storage.list('guest'), now, timeZone);
    const [outbox, unreflected, snapshot] = await Promise.all([
      deps.storage.list('account'),
      deps.storage.listUnreflected(),
      readSnapshot(deps.storage),
    ]);
    return reconcileSummary(snapshot, [...unreflected, ...outbox], now, timeZone);
  }

  const wrote = () => {
    try {
      deps.onWrite?.();
    } catch {
      // agendar o sync nunca pode derrubar a gravação
    }
  };

  return create<ProgressState>()((set, get) => {
    async function refresh(): Promise<void> {
      try {
        const { summary } = await readView();
        set({ status: 'ready', persistence: deps.storage.kind, summary });
      } catch {
        set({ persistence: deps.storage.kind });
      }
    }

    return {
      status: 'idle',
      persistence: deps.storage.kind,
      summary: EMPTY_SUMMARY,
      refresh,
      load() {
        if (!subscribed) {
          subscribed = true;
          deps.storage.subscribe(() => void refresh());
        }
        loading ??= (async () => {
          set({ status: 'loading' });
          try {
            const { summary } = await readView();
            set({ status: 'ready', persistence: deps.storage.kind, summary });
          } catch {
            set({ status: 'error', persistence: deps.storage.kind });
          } finally {
            loading = null;
          }
        })();
        return loading;
      },
      async setDailyGoal(goalXp) {
        if (get().summary.dailyGoalXp === goalXp && get().status === 'ready') return true;
        try {
          const eventId = newUuid();
          await deps.storage.append(deps.scope(), eventId, ({ deviceId, clientSeq }) => ({
            event: DailyGoalSetEventSchema.parse({
              eventId,
              type: 'daily_goal.set',
              schemaVersion: 1,
              payload: { goalXp },
              contentVersion: CONTENT_VERSION,
              deviceId,
              clientSeq,
              clientTs: deps.now().toISOString(),
              clientTz: deps.timeZone(),
            }),
          }));
          const { summary } = await readView();
          set({ status: 'ready', persistence: deps.storage.kind, summary });
          wrote();
          return true;
        } catch {
          set({ persistence: deps.storage.kind });
          return false;
        }
      },
      async recordReviewGraded({ cardId, grade }) {
        if (!isKnownReviewCardId(cardId)) return false;
        try {
          const eventId = newUuid();
          await deps.storage.append(deps.scope(), eventId, ({ deviceId, clientSeq }) => ({
            event: ReviewGradedEventSchema.parse({
              eventId,
              type: 'review.graded',
              schemaVersion: 1,
              payload: { cardId, grade },
              contentVersion: CONTENT_VERSION,
              deviceId,
              clientSeq,
              clientTs: deps.now().toISOString(),
              clientTz: deps.timeZone(),
            }),
          }));
          await refresh();
          wrote();
          return true;
        } catch {
          set({ persistence: deps.storage.kind });
          return false;
        }
      },
      async recordLessonCompleted(completion) {
        const failed = (): CompletionOutcome => ({
          status: 'error',
          awardedXp: 0,
          reason: null,
          totalXp: get().summary.totalXp,
        });
        try {
          const status = await deps.storage.append(
            deps.scope(),
            completion.eventId,
            ({ deviceId, clientSeq }) => ({
              lessonXp: completion.lesson.xp,
              event: LessonCompletedEventSchema.parse({
                eventId: completion.eventId,
                type: 'lesson.completed',
                schemaVersion: 1,
                payload: {
                  lessonId: completion.lesson.id,
                  exercisesTotal: completion.exercisesTotal,
                  exercisesCorrect: completion.exercisesCorrect,
                  durationSeconds: completion.durationSeconds,
                },
                contentVersion: CONTENT_VERSION,
                deviceId,
                clientSeq,
                clientTs: deps.now().toISOString(),
                clientTz: deps.timeZone(),
              }),
            }),
          );
          const { summary, ledger } = await readView();
          const entry = ledger.entries.find((e) => e.eventId === completion.eventId);
          set({ status: 'ready', persistence: deps.storage.kind, summary });
          if (status === 'added') wrote();
          return {
            status,
            awardedXp: entry?.xp ?? 0,
            reason: entry?.reason ?? null,
            totalXp: summary.totalXp,
          };
        } catch {
          set({ persistence: deps.storage.kind });
          return failed();
        }
      },
    };
  });
}

function defaultDeps(): ProgressDeps {
  const { storage, session } = getSyncRuntime();
  return {
    storage,
    scope: () => scopeOf(session.getState().mode),
    now: () => new Date(),
    timeZone: deviceTimeZone,
    onWrite: noteLocalWrite,
  };
}

type ProgressStore = ReturnType<typeof createProgressStore>;
let active: ProgressStore | null = null;

function current(): ProgressStore {
  active ??= createProgressStore(defaultDeps());
  return active;
}

/** Hook com a mesma API do Zustand, apontando para o repositório ativo (criado sob demanda). */
export function useProgressStore<T>(selector: (state: ProgressState) => T): T {
  return current()(selector);
}

export function getProgressState(): ProgressState {
  return current().getState();
}

/** Troca o repositório/relógio (testes). Zera o estado em memória. */
export function configureProgress(deps: Partial<ProgressDeps> = {}): void {
  active = createProgressStore({ ...defaultDeps(), ...deps });
}
