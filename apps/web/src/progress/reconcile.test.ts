import { describe, expect, it } from 'vitest';
import { newUuid } from './uuid';
import { reconcileSummary } from './reconcile';
import { summarize } from './summary';
import type { StoredGoalEvent, StoredLessonEvent, StoredRecord } from './eventStore';
import { lessonRecord, snapshotOf, syncState } from '../sync/testSupport';

const TZ = 'America/Rio_Branco';
const NOW = new Date('2026-11-15T15:00:00.000Z'); // 10:00 em Rio Branco, dia 15
let seq = 0;
const lesson = (over: Parameters<typeof lessonRecord>[2] = {}): StoredLessonEvent =>
  lessonRecord(newUuid(), { deviceId: 'dev', clientSeq: (seq += 1) }, over);
const goal = (goalXp: 10 | 20 | 30 | 50, clientTs: string): StoredGoalEvent => ({
  event: {
    eventId: newUuid(),
    type: 'daily_goal.set',
    schemaVersion: 1,
    payload: { goalXp },
    contentVersion: 'dev',
    deviceId: 'dev',
    clientSeq: (seq += 1),
    clientTs,
    clientTz: TZ,
  },
});

describe('reconcileSummary', () => {
  it('sem snapshot e sem pendentes: tudo zerado', () => {
    const { summary } = reconcileSummary(null, [], NOW, TZ);
    expect(summary).toMatchObject({ totalXp: 0, todayXp: 0, lessonsCompleted: 0, dailyGoalXp: 20 });
  });

  it('sem snapshot equivale à estimativa local pura (mesmas funções de packages/shared)', () => {
    const records: StoredRecord[] = [lesson(), lesson({ lessonId: 'u01.l02' }), lesson()];
    const local = summarize(records, NOW, TZ).summary;
    const merged = reconcileSummary(null, records, NOW, TZ).summary;
    expect(merged).toEqual(local);
  });

  it('o servidor prevalece e o que está pendente entra por cima', () => {
    const snapshot = snapshotOf({
      state: syncState({
        xpTotal: 100,
        todayXp: 20,
        streak: { current: 3, best: 5, lastDate: '2026-11-15' },
      }),
      lessons: [
        {
          lessonId: 'u01.l01',
          completions: 4,
          bestScore: 100,
          firstCompletedAt: '2026-11-10T12:00:00.000Z',
          lastCompletedAt: '2026-11-15T14:00:00.000Z',
        },
      ],
      history: [
        {
          date: '2026-11-15',
          xp: 20,
          lessonsCompleted: 1,
          goalXp: 20,
          goalMet: true,
          countsForStreak: true,
        },
        {
          date: '2026-11-14',
          xp: 20,
          lessonsCompleted: 1,
          goalXp: 20,
          goalMet: true,
          countsForStreak: true,
        },
        {
          date: '2026-11-13',
          xp: 20,
          lessonsCompleted: 1,
          goalXp: 20,
          goalMet: true,
          countsForStreak: true,
        },
      ],
    });
    const { summary } = reconcileSummary(snapshot, [lesson({ lessonId: 'u01.l02' })], NOW, TZ);
    expect(summary).toMatchObject({
      totalXp: 120,
      todayXp: 40,
      lessonsCompleted: 5,
      completedLessonIds: ['u01.l01', 'u01.l02'],
      streak: { current: 3, best: 5, activeToday: true },
    });
    expect(summary.week.at(-1)).toMatchObject({ date: '2026-11-15', xp: 40, goalMet: true });
    expect(summary.week.at(-2)).toMatchObject({ date: '2026-11-14', xp: 20, goalMet: true });
  });

  it('o teto diário desconta o XP que o servidor já contou no dia', () => {
    const snapshot = snapshotOf({ state: syncState({ xpTotal: 490, todayXp: 490 }) });
    const { summary, ledger } = reconcileSummary(snapshot, [lesson()], NOW, TZ);
    expect(summary.totalXp).toBe(500);
    expect(summary.todayXp).toBe(500);
    expect(ledger.entries[0]).toMatchObject({ xp: 10, reason: 'capped' });
  });

  it('streak do servidor maior que a janela do histórico continua contando', () => {
    const snapshot = snapshotOf({
      state: syncState({ streak: { current: 45, best: 45, lastDate: '2026-11-14' } }),
      history: [],
    });
    const { summary } = reconcileSummary(snapshot, [lesson()], NOW, TZ);
    expect(summary.streak).toMatchObject({ current: 46, best: 46, activeToday: true });
  });

  it('meta pendente vale na hora; sem ela vale a do servidor', () => {
    const snapshot = snapshotOf({
      state: syncState({ dailyGoalXp: 30, todayXp: 25, xpTotal: 25 }),
    });
    expect(reconcileSummary(snapshot, [], NOW, TZ).summary.dailyGoalXp).toBe(30);
    const withGoal = reconcileSummary(
      snapshot,
      [goal(50, '2026-11-15T14:00:00.000Z')],
      NOW,
      TZ,
    ).summary;
    expect(withGoal).toMatchObject({ dailyGoalXp: 50, goalMetToday: false });
  });

  it('cartões vencidos: nota pendente reagenda o cartão do servidor', () => {
    const snapshot = snapshotOf({
      reviewCards: [
        {
          cardId: 'chord.em',
          easiness: 2.5,
          intervalDays: 1,
          repetitions: 1,
          dueAt: '2026-11-14T12:00:00.000Z',
          lastReviewedAt: '2026-11-13T12:00:00.000Z',
        },
        {
          cardId: 'chord.g',
          easiness: 2.5,
          intervalDays: 1,
          repetitions: 1,
          dueAt: '2026-11-14T12:00:00.000Z',
          lastReviewedAt: '2026-11-13T12:00:00.000Z',
        },
      ],
    });
    const graded: StoredRecord = {
      event: {
        eventId: newUuid(),
        type: 'review.graded',
        schemaVersion: 1,
        payload: { cardId: 'chord.em', grade: 5 },
        contentVersion: 'dev',
        deviceId: 'dev',
        clientSeq: 99,
        clientTs: '2026-11-15T14:00:00.000Z',
        clientTz: TZ,
      },
    };
    expect(reconcileSummary(snapshot, [], NOW, TZ).summary.reviewDueCount).toBe(2);
    expect(reconcileSummary(snapshot, [graded], NOW, TZ).summary.reviewDueCount).toBe(1);
  });
});
