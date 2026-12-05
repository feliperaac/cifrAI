import { describe, expect, it } from 'vitest';
import { createMemoryStorage } from '../sync/storage';
import type { ProgressStorage } from '../sync/types';
import { createProgressStore, type LessonCompletion } from './progressStore';
import { newUuid } from './uuid';

const completion = (over: Partial<LessonCompletion> = {}): LessonCompletion => ({
  eventId: newUuid(),
  lesson: { id: 'u01.l01', xp: 20 },
  exercisesTotal: 8,
  exercisesCorrect: 6,
  durationSeconds: 120,
  ...over,
});

function setup(
  initial = '2026-11-15T15:00:00.000Z',
  store: ProgressStorage = createMemoryStorage(),
) {
  let now = new Date(initial);
  const progress = createProgressStore({
    storage: store,
    scope: () => 'guest',
    now: () => now,
    timeZone: () => 'America/Rio_Branco',
  });
  return { store, progress, advance: (iso: string) => (now = new Date(iso)) };
}

describe('progressStore', () => {
  it('load: vazio → ready com zeros', async () => {
    const { progress } = setup();
    expect(progress.getState().status).toBe('idle');
    await progress.getState().load();
    expect(progress.getState()).toMatchObject({
      status: 'ready',
      summary: { totalXp: 0, todayXp: 0, lessonsCompleted: 0, lastCompletedAt: null },
    });
  });

  it('load com falha de leitura vira error e pode tentar de novo', async () => {
    let fail = true;
    const store: ProgressStorage = {
      ...createMemoryStorage(),
      list: () => (fail ? Promise.reject(new Error('x')) : Promise.resolve([])),
    };
    const { progress } = setup(undefined, store);
    await progress.getState().load();
    expect(progress.getState().status).toBe('error');
    fail = false;
    await progress.getState().load();
    expect(progress.getState().status).toBe('ready');
  });

  it('registra o evento no formato do ADR-0002 e soma o XP', async () => {
    const { progress, store } = setup();
    const c = completion();
    const outcome = await progress.getState().recordLessonCompleted(c);
    expect(outcome).toEqual({ status: 'added', awardedXp: 20, reason: 'full', totalXp: 20 });
    const [stored] = await store.list('guest');
    expect(stored?.event).toEqual({
      eventId: c.eventId,
      type: 'lesson.completed',
      schemaVersion: 1,
      payload: {
        lessonId: 'u01.l01',
        exercisesTotal: 8,
        exercisesCorrect: 6,
        durationSeconds: 120,
      },
      contentVersion: 'dev',
      deviceId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      clientSeq: 1,
      clientTs: '2026-11-15T15:00:00.000Z',
      clientTz: 'America/Rio_Branco',
    });
    expect(stored?.event.payload).not.toHaveProperty('xp');
    expect(progress.getState().summary).toMatchObject({
      totalXp: 20,
      todayXp: 20,
      lessonsCompleted: 1,
    });
  });

  it('idempotente: o mesmo eventId não duplica o XP e devolve o mesmo resultado', async () => {
    const { progress } = setup();
    const c = completion();
    const first = await progress.getState().recordLessonCompleted(c);
    const again = await progress.getState().recordLessonCompleted(c);
    expect(again).toEqual({ ...first, status: 'duplicate' });
    expect(progress.getState().summary.totalXp).toBe(20);
  });

  it('repetição no mesmo dia rende 20%; XP do dia soma ambos', async () => {
    const { progress, advance } = setup();
    await progress.getState().recordLessonCompleted(completion());
    advance('2026-11-15T18:00:00.000Z');
    const second = await progress.getState().recordLessonCompleted(completion());
    expect(second).toMatchObject({ awardedXp: 4, reason: 'repeat', totalXp: 24 });
    expect(progress.getState().summary.todayXp).toBe(24);
  });

  it('no dia seguinte o XP do dia zera mas o total continua', async () => {
    const { progress, advance } = setup();
    await progress.getState().recordLessonCompleted(completion());
    advance('2026-11-16T15:00:00.000Z');
    await progress.getState().load();
    expect(progress.getState().summary).toMatchObject({ totalXp: 20, todayXp: 0 });
    const next = await progress.getState().recordLessonCompleted(completion());
    expect(next).toMatchObject({ awardedXp: 20, reason: 'full', totalXp: 40 });
    expect(progress.getState().summary.todayXp).toBe(20);
  });

  it('"hoje" respeita o fuso: 02:00 UTC de 16/11 ainda é dia 15 em Rio Branco', async () => {
    const { progress } = setup('2026-11-16T02:00:00.000Z');
    await progress.getState().recordLessonCompleted(completion());
    const summary = progress.getState().summary;
    expect(summary.todayXp).toBe(20);
    expect(summary.lastCompletedAt).toBe('2026-11-16T02:00:00.000Z');
  });

  it('payload inválido (acertos > total) vira error e não grava', async () => {
    const { progress, store } = setup();
    const outcome = await progress
      .getState()
      .recordLessonCompleted(completion({ exercisesCorrect: 9, exercisesTotal: 2 }));
    expect(outcome).toMatchObject({ status: 'error', awardedXp: 0 });
    expect(await store.list('guest')).toEqual([]);
  });

  it('expõe a persistência atual (memória) para a UI avisar', async () => {
    const { progress } = setup();
    await progress.getState().load();
    expect(progress.getState().persistence).toBe('memory');
  });
});

describe('progressStore: revisão e gancho de sync', () => {
  it('recordReviewGraded grava review.graded de cartão chord.* e recusa cartão desconhecido', async () => {
    const { progress, store } = setup();
    expect(await progress.getState().recordReviewGraded({ cardId: 'chord.em', grade: 4 })).toBe(
      true,
    );
    expect(await progress.getState().recordReviewGraded({ cardId: 'chord.xyz', grade: 4 })).toBe(
      false,
    );
    expect(await progress.getState().recordReviewGraded({ cardId: 'chord.em', grade: 9 })).toBe(
      false,
    );
    const log = await store.list('guest');
    expect(log).toHaveLength(1);
    expect(log[0]?.event).toMatchObject({
      type: 'review.graded',
      payload: { cardId: 'chord.em', grade: 4 },
    });
    expect(progress.getState().summary.totalXp).toBe(0); // fato puro: sem XP
  });

  it('chama onWrite só quando grava de fato (duplicado não agenda sync)', async () => {
    const storage = createMemoryStorage();
    let writes = 0;
    const progress = createProgressStore({
      storage,
      scope: () => 'account',
      now: () => new Date('2026-11-15T15:00:00.000Z'),
      timeZone: () => 'America/Rio_Branco',
      onWrite: () => (writes += 1),
    });
    const c = completion();
    await progress.getState().recordLessonCompleted(c);
    await progress.getState().recordLessonCompleted(c);
    await progress.getState().setDailyGoal(50);
    expect(writes).toBe(2);
    expect((await storage.list('account')).length).toBe(2);
    expect(await storage.list('guest')).toEqual([]);
  });

  it('um onWrite que lança não derruba a gravação', async () => {
    const progress = createProgressStore({
      storage: createMemoryStorage(),
      scope: () => 'guest',
      now: () => new Date('2026-11-15T15:00:00.000Z'),
      timeZone: () => 'America/Rio_Branco',
      onWrite: () => {
        throw new Error('x');
      },
    });
    expect(await progress.getState().recordLessonCompleted(completion())).toMatchObject({
      status: 'added',
    });
  });
});

describe('progressStore: streak, meta e progresso por lição', () => {
  it('lição concluída aparece em completedLessonIds e persiste no log', async () => {
    const store = createMemoryStorage();
    const { progress } = setup(undefined, store);
    await progress
      .getState()
      .recordLessonCompleted(completion({ lesson: { id: 'u02.l01', xp: 20 } }));
    expect(progress.getState().summary.completedLessonIds).toEqual(['u02.l01']);

    const reopened = setup(undefined, store).progress;
    await reopened.getState().load();
    expect(reopened.getState().summary.completedLessonIds).toEqual(['u02.l01']);
  });

  it('streak por localDate no fuso do aparelho e meta atingida com XP >= meta', async () => {
    const { progress, advance } = setup('2026-11-14T15:00:00.000Z');
    await progress.getState().recordLessonCompleted(completion());
    advance('2026-11-15T15:00:00.000Z');
    await progress
      .getState()
      .recordLessonCompleted(completion({ lesson: { id: 'u01.l02', xp: 20 } }));
    const { summary } = progress.getState();
    expect(summary.streak).toMatchObject({ current: 2, best: 2, activeToday: true });
    expect(summary.dailyGoalXp).toBe(20);
    expect(summary.goalMetToday).toBe(true);
    expect(summary.week.at(-1)).toMatchObject({
      date: '2026-11-15',
      xp: 20,
      active: true,
      goalMet: true,
    });
  });

  it('hoje sem lição não zera o streak (pendente)', async () => {
    const { progress, advance } = setup('2026-11-14T15:00:00.000Z');
    await progress.getState().recordLessonCompleted(completion());
    advance('2026-11-15T15:00:00.000Z');
    await progress.getState().load();
    await progress
      .getState()
      .recordLessonCompleted(completion({ eventId: newUuid(), lesson: { id: 'u01.l01', xp: 20 } }));
    advance('2026-11-16T10:00:00.000Z');
    await progress.getState().setDailyGoal(10);
    expect(progress.getState().summary.streak).toMatchObject({
      current: 2,
      activeToday: false,
      pendingToday: true,
    });
  });

  it('setDailyGoal grava daily_goal.set, vale hoje e não muda o passado', async () => {
    const { progress, store, advance } = setup('2026-11-14T15:00:00.000Z');
    await progress.getState().recordLessonCompleted(completion());
    advance('2026-11-15T15:00:00.000Z');
    expect(await progress.getState().setDailyGoal(50)).toBe(true);
    const { summary } = progress.getState();
    expect(summary.dailyGoalXp).toBe(50);
    expect(summary.week.find((d) => d.date === '2026-11-14')?.goalMet).toBe(true); // 20 XP >= 20 (padrão)
    const log = await store.list('guest');
    expect(log.map((r) => r.event.type)).toEqual(['lesson.completed', 'daily_goal.set']);
    expect(log[1]?.event.clientSeq).toBe(2);
  });

  it('setDailyGoal com a mesma meta não cria evento', async () => {
    const { progress, store } = setup();
    await progress.getState().load();
    await progress.getState().setDailyGoal(20);
    expect(await store.list('guest')).toHaveLength(0);
  });

  it('falha ao gravar a meta devolve false', async () => {
    const store: ProgressStorage = {
      ...createMemoryStorage(),
      append: () => Promise.reject(new Error('x')),
    };
    const { progress } = setup(undefined, store);
    await progress.getState().load();
    expect(await progress.getState().setDailyGoal(30)).toBe(false);
  });
});
