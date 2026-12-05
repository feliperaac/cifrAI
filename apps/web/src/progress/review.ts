import { applyGrade, type CardState, type ProgressResponse } from '@cifrai/shared';
import { isReviewRecord, type StoredRecord } from './eventStore';

/** Cartões vencidos: estado do servidor com as notas pendentes aplicadas por cima (SM-2 é puro). */
export function reviewDueCount(
  snapshot: ProgressResponse | null,
  pending: readonly StoredRecord[],
  now: Date,
): number {
  const cards = new Map<string, CardState | null>();
  for (const card of snapshot?.reviewCards ?? []) {
    cards.set(card.cardId, {
      easiness: card.easiness,
      intervalDays: card.intervalDays,
      repetitions: card.repetitions,
      dueAt: card.dueAt,
      lastReviewedAt: card.lastReviewedAt ?? card.dueAt,
    });
  }
  const grades = pending
    .filter(isReviewRecord)
    .map(({ event }) => event)
    .sort((a, b) =>
      a.clientTs === b.clientTs ? a.clientSeq - b.clientSeq : a.clientTs < b.clientTs ? -1 : 1,
    );
  for (const event of grades) {
    cards.set(
      event.payload.cardId,
      applyGrade(cards.get(event.payload.cardId) ?? null, event.payload.grade, event.clientTs),
    );
  }
  const nowIso = now.toISOString();
  return [...cards.values()].filter((card) => card !== null && card.dueAt <= nowIso).length;
}
