import {
  addDays,
  buildXpLedger,
  computeStreak,
  compareCanonical,
  DAILY_XP_CAP,
  DEFAULT_DAILY_GOAL_XP,
  isGoalMet,
  lastDays,
  localDateOf,
  type ProgressResponse,
  type XpLedger,
  type XpLedgerEntry,
} from '@cifrai/shared';
import { isGoalRecord, isLessonRecord, type StoredRecord } from './eventStore';
import { reviewDueCount } from './review';
import { EMPTY_SUMMARY, WEEK_LENGTH, type ProgressSummary } from './summary';

/**
 * Reconciliação otimista (ADR-0002 item 1): a visão do servidor (`GET /v1/progress`) prevalece e o que
 * o servidor ainda não conhece (outbox + confirmados que o snapshot não cobre) é aplicado POR CIMA
 * com as mesmas funções puras de `packages/shared`. É estimativa: o XP de repetição considera só os
 * eventos pendentes, e o teto diário desconta o que o servidor já contou no dia.
 */
export function reconcileSummary(
  snapshot: ProgressResponse | null,
  pending: readonly StoredRecord[],
  now: Date,
  timeZone: string,
): { summary: ProgressSummary; ledger: XpLedger } {
  const today = localDateOf(now.toISOString(), timeZone);
  const state = snapshot?.state;
  const history = new Map((snapshot?.history ?? []).map((day) => [day.date, day]));
  const serverXp = (date: string): number =>
    snapshot !== null && date === snapshot.today
      ? (state?.todayXp ?? 0)
      : (history.get(date)?.xp ?? 0);

  // XP pendente por dia, limitado ao espaço que sobra no teto diário do servidor.
  const base = buildXpLedger(pending.filter(isLessonRecord));
  const added: Record<string, number> = {};
  const entries: XpLedgerEntry[] = base.entries.map((entry) => {
    const room = Math.max(
      0,
      DAILY_XP_CAP - serverXp(entry.localDate) - (added[entry.localDate] ?? 0),
    );
    const xp = Math.min(entry.xp, room);
    added[entry.localDate] = (added[entry.localDate] ?? 0) + xp;
    return { ...entry, xp, reason: xp < entry.xp ? 'capped' : entry.reason };
  });
  const ledger: XpLedger = { entries, total: base.total, byDay: added };
  const dayXp = (date: string): number => serverXp(date) + (added[date] ?? 0);

  const pendingGoals = pending
    .filter(isGoalRecord)
    .map(({ event }) => event)
    .filter((event) => localDateOf(event.clientTs, event.clientTz) <= today)
    .sort((a, b) =>
      compareCanonical(
        { effectiveTs: a.clientTs, deviceId: a.deviceId, clientSeq: a.clientSeq, serverSeq: 0 },
        { effectiveTs: b.clientTs, deviceId: b.deviceId, clientSeq: b.clientSeq, serverSeq: 0 },
      ),
    );
  const dailyGoalXp =
    pendingGoals.at(-1)?.payload.goalXp ?? state?.dailyGoalXp ?? DEFAULT_DAILY_GOAL_XP;

  const activeDates = new Set<string>(entries.map((entry) => entry.localDate));
  const streakDays = new Set<string>(activeDates);
  for (const day of snapshot?.history ?? []) if (day.countsForStreak) streakDays.add(day.date);
  // O histórico cobre só uma janela; a sequência do servidor pode ser mais longa que ela.
  if (state !== undefined && state.streak.lastDate !== null) {
    for (let i = 0; i < state.streak.current; i += 1) {
      streakDays.add(addDays(state.streak.lastDate, -i));
    }
  }
  const streak = computeStreak(
    [...streakDays].map((localDate) => ({ localDate })),
    today,
  );

  const todayXp = dayXp(today);
  const lessons = snapshot?.lessons ?? [];
  const lastServer = lessons.reduce<string | null>(
    (acc, lesson) =>
      lesson.lastCompletedAt !== null && (acc === null || lesson.lastCompletedAt > acc)
        ? lesson.lastCompletedAt
        : acc,
    null,
  );
  const lastPending = pending
    .filter(isLessonRecord)
    .reduce<string | null>(
      (acc, { event }) => (acc === null || event.clientTs > acc ? event.clientTs : acc),
      null,
    );

  const summary: ProgressSummary = {
    totalXp: (state?.xpTotal ?? 0) + entries.reduce((sum, entry) => sum + entry.xp, 0),
    todayXp,
    lessonsCompleted: lessons.reduce((sum, lesson) => sum + lesson.completions, 0) + entries.length,
    lastCompletedAt:
      lastPending !== null && (lastServer === null || lastPending > lastServer)
        ? lastPending
        : lastServer,
    today,
    streak: { ...streak, best: Math.max(streak.best, state?.streak.best ?? 0) },
    dailyGoalXp,
    goalMetToday: isGoalMet(todayXp, dailyGoalXp),
    completedLessonIds: [
      ...new Set([
        ...lessons.filter((lesson) => lesson.completions > 0).map((lesson) => lesson.lessonId),
        ...entries.map((entry) => entry.lessonId),
      ]),
    ],
    week: lastDays(today, WEEK_LENGTH).map((date) => {
      const server = history.get(date);
      const touched = (added[date] ?? 0) > 0 || (date === today && pendingGoals.length > 0);
      return {
        date,
        xp: dayXp(date),
        active: activeDates.has(date) || (server?.countsForStreak ?? false),
        goalMet:
          server !== undefined && !touched
            ? server.goalMet
            : isGoalMet(
                dayXp(date),
                date === today ? dailyGoalXp : (server?.goalXp ?? dailyGoalXp),
              ),
      };
    }),
    reviewDueCount: reviewDueCount(snapshot, pending, now),
  };
  return { summary: { ...EMPTY_SUMMARY, ...summary }, ledger };
}
