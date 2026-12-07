import {
  RULES_VERSION,
  addDays,
  currentGoal,
  deriveDay,
  extendCard,
  goalForDay,
  isPlausibleDuration,
  mergeLessonProgress,
  replayCard,
  summarizeStreak,
  type CardGradeEvent,
  type CardState,
  type DerivationRules,
} from '@cifrai/shared';
import type { ContentCatalog } from '../content/catalog.js';
import type {
  DailyActivityRow,
  LessonProgressRow,
  NewEventRow,
  ProgressStateRow,
  ProgressTx,
  ReviewCardRow,
  StoredLessonEvent,
} from './types.js';

/** Dependencias da dobra: catalogo (XP e duracao plausivel) e regras de derivacao. */
export interface ProjectionContext {
  catalog: ContentCatalog;
  rules: DerivationRules;
}

/** O que a dobra le de um evento: o mesmo para eventos recem-aceitos (sync) e para o replay do log (rebuild). */
export interface ProjectedEvent {
  row: Pick<
    NewEventRow,
    'type' | 'subjectKey' | 'localDate' | 'effectiveTs' | 'clientSeq' | 'deviceId'
  >;
  event: { payload: unknown };
}

/**
 * Efeito de eventos JA gravados no log sobre as projecoes (daily_activity, lesson_progress, review_cards) e
 * sobre o estado. O sync chama so com os eventos novos, sobre a projecao atual; o `rebuildUserProjections`,
 * com todos os eventos, sobre projecoes vazias: e a mesma dobra (ADR-0002, criterio 3). Nao grava o estado
 * (`saveState` e do chamador) nem toca em aparelho/claim de convidado (isso e do sync).
 */
export async function projectEvents(
  tx: ProgressTx,
  ctx: ProjectionContext,
  userId: string,
  state: ProgressStateRow,
  accepted: ProjectedEvent[],
  today: string,
): Promise<ProgressStateRow> {
  const { rules } = ctx;
  const lessonOf = (id: string) => ctx.catalog.lessonById(id);
  // So `lesson.completed` e `daily_goal.set` alteram XP, streak, meta e licoes. Os demais tipos
  // (exercise.answered, review.graded, practice.self_reported) ficam so no log e nao passam daqui.
  const lessonEvents = accepted.filter((p) => p.row.type === 'lesson.completed');
  const goalSets = accepted.filter((p) => p.row.type === 'daily_goal.set');

  // Dias afetados: os dos eventos novos e, se a meta mudou, os dias recentes ja registrados.
  const dates = new Set(lessonEvents.map((p) => p.row.localDate));
  if (goalSets.length > 0) {
    const windowStart = addDays(today, -rules.streakBackfillDays);
    const earliest = goalSets.map((p) => p.row.localDate).sort()[0]!;
    for (const row of await tx.dailyActivitySince(
      userId,
      earliest > windowStart ? earliest : windowStart,
    )) {
      dates.add(row.date);
    }
  }

  // Metas: so as dos dias afetados em diante, mais a ultima anterior (nao le o historico inteiro).
  // Sem dia afetado, so a meta vigente importa: o `fromDate` no futuro devolve apenas a ultima.
  const goalEvents =
    dates.size > 0 || goalSets.length > 0
      ? await tx.goalEvents(userId, dates.size > 0 ? [...dates].sort()[0]! : '9999-12-31')
      : [];

  let xpDelta = 0;
  let streakChanged = false;
  if (dates.size > 0) {
    const list = [...dates];
    const oldRows = await tx.dailyActivity(userId, list);
    const stored = await tx.lessonEventsForDays(userId, list);
    const oldByDate = new Map(oldRows.map((r) => [r.date, r]));
    const byDate = new Map<string, StoredLessonEvent[]>();
    for (const e of stored) byDate.set(e.localDate, [...(byDate.get(e.localDate) ?? []), e]);

    const changed: DailyActivityRow[] = [];
    for (const [date, events] of byDate) {
      const day = deriveDay(events, lessonOf, goalForDay(goalEvents, date), rules);
      const row: DailyActivityRow = {
        date,
        xp: day.xp,
        lessonsCompleted: day.lessonsCompleted,
        goalXp: day.goalXp,
        goalMet: day.goalMet,
        countsForStreak: day.countsForStreak,
      };
      const old = oldByDate.get(date);
      xpDelta += row.xp - (old?.xp ?? 0);
      if ((old?.countsForStreak ?? false) !== row.countsForStreak) streakChanged = true;
      if (!old || JSON.stringify(old) !== JSON.stringify(row)) changed.push(row);
    }
    if (changed.length > 0) await tx.upsertDailyActivity(userId, changed);
  }

  if (lessonEvents.length > 0) {
    // Progresso por licao: soma os eventos NOVOS (plausiveis) ao que ja esta gravado. Igual a reler o
    // log inteiro, porque o log so cresce e cada evento entra uma vez (idempotencia por eventId).
    const lessonIds = [...new Set(lessonEvents.map((p) => p.row.subjectKey))];
    const current = new Map(
      (await tx.lessonProgress(userId, lessonIds)).map((r) => [r.lessonId, r]),
    );
    const rows: LessonProgressRow[] = [];
    for (const lessonId of lessonIds) {
      const lesson = lessonOf(lessonId);
      const added = lessonEvents
        .filter(
          (p) =>
            p.row.subjectKey === lessonId &&
            lesson !== undefined &&
            isPlausibleDuration(
              (p.event.payload as { durationSeconds: number }).durationSeconds,
              lesson.exerciseCount,
              rules.minSecondsPerExercise,
            ),
        )
        .map((p) => {
          const payload = p.event.payload as {
            exercisesTotal: number;
            exercisesCorrect: number;
          };
          return {
            effectiveTs: p.row.effectiveTs.toISOString(),
            exercisesTotal: payload.exercisesTotal,
            exercisesCorrect: payload.exercisesCorrect,
          };
        });
      const prev = current.get(lessonId);
      const derived = mergeLessonProgress(
        prev && prev.firstCompletedAt && prev.lastCompletedAt
          ? {
              completions: prev.completions,
              bestScore: prev.bestScore,
              firstCompletedAt: prev.firstCompletedAt.toISOString(),
              lastCompletedAt: prev.lastCompletedAt.toISOString(),
            }
          : null,
        added,
      );
      if (derived && added.length > 0) {
        rows.push({
          lessonId,
          completions: derived.completions,
          bestScore: derived.bestScore,
          firstCompletedAt: new Date(derived.firstCompletedAt),
          lastCompletedAt: new Date(derived.lastCompletedAt),
        });
      }
    }
    if (rows.length > 0) await tx.upsertLessonProgress(userId, rows);
  }

  await projectReviews(tx, userId, accepted);

  const summary = streakChanged
    ? summarizeStreak(await tx.streakDays(userId))
    : { current: state.streakCurrent, best: state.streakBest, lastDate: state.streakLastDate };

  return {
    xpTotal: Math.max(0, state.xpTotal + xpDelta),
    streakCurrent: summary.current,
    streakBest: Math.max(summary.best, state.streakBest),
    streakLastDate: summary.lastDate,
    dailyGoalXp: goalSets.length > 0 ? currentGoal(goalEvents) : state.dailyGoalXp,
    rulesVersion: RULES_VERSION,
    stateVersion: state.stateVersion + 1,
    progressEpoch: state.progressEpoch,
  };
}

/**
 * Revisao espacada (ADR-0002 item 4). SM-2 depende da ordem, entao o cartao e sempre o resultado da dobra
 * das notas em ordem canonica. Caminho rapido: notas novas todas POSTERIORES ao ultimo `lastReviewedAt` do
 * cartao somam sobre a projecao gravada. Qualquer outro caso (fora de ordem, empate, cartao sem linha ou
 * empate entre as novas) faz replay LOCALIZADO: so as notas daquele `(userId, cardId)` no log, que ja
 * inclui as recem-inseridas e as LATE. Nunca relê o historico do usuario.
 */
async function projectReviews(
  tx: ProgressTx,
  userId: string,
  accepted: ProjectedEvent[],
): Promise<void> {
  const byCard = new Map<string, CardGradeEvent[]>();
  for (const p of accepted) {
    if (p.row.type !== 'review.graded') continue;
    const grade = (p.event.payload as { grade: number }).grade;
    const list = byCard.get(p.row.subjectKey) ?? [];
    // serverSeq real so existe no banco; o placeholder 0 so e usado se nao houver empate (ver abaixo).
    list.push({
      grade,
      effectiveTs: p.row.effectiveTs.toISOString(),
      deviceId: p.row.deviceId,
      clientSeq: p.row.clientSeq,
      serverSeq: 0,
    });
    byCard.set(p.row.subjectKey, list);
  }
  if (byCard.size === 0) return;

  const cardIds = [...byCard.keys()];
  const current = new Map((await tx.reviewCards(userId, cardIds)).map((c) => [c.cardId, c]));
  const toState = (row: ReviewCardRow | undefined): CardState | null =>
    row && row.lastReviewedAt
      ? {
          easiness: row.easiness,
          intervalDays: row.intervalDays,
          repetitions: row.repetitions,
          dueAt: row.dueAt.toISOString(),
          lastReviewedAt: row.lastReviewedAt.toISOString(),
        }
      : null;
  const hasTie = (events: CardGradeEvent[]) =>
    new Set(events.map((e) => `${e.effectiveTs}|${e.deviceId}|${e.clientSeq}`)).size !==
    events.length;

  const results = new Map<string, CardState | null>();
  const needReplay: string[] = [];
  for (const [cardId, added] of byCard) {
    const extended = hasTie(added) ? null : extendCard(toState(current.get(cardId)), added);
    if (extended) results.set(cardId, extended);
    else needReplay.push(cardId);
  }
  if (needReplay.length > 0) {
    const log = new Map<string, CardGradeEvent[]>();
    for (const e of await tx.reviewEventsForCards(userId, needReplay)) {
      const key = e.cardId;
      log.set(key, [...(log.get(key) ?? []), e]);
    }
    for (const cardId of needReplay) results.set(cardId, replayCard(log.get(cardId) ?? []));
  }

  const rows: ReviewCardRow[] = [];
  for (const [cardId, card] of results) {
    if (!card) continue;
    rows.push({
      cardId,
      easiness: card.easiness,
      intervalDays: card.intervalDays,
      repetitions: card.repetitions,
      dueAt: new Date(card.dueAt),
      lastReviewedAt: new Date(card.lastReviewedAt),
    });
  }
  await tx.upsertReviewCards(userId, rows);
}
