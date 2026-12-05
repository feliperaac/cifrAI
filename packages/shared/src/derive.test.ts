import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  compareCanonical,
  currentGoal,
  deriveDay,
  deriveLessonProgress,
  goalForDay,
  mergeLessonProgress,
  resolveEventTime,
  streakAsOf,
  summarizeStreak,
  type DayLessonEvent,
  type EventTimeInput,
  type LessonRule,
} from './derive.js';
import { SyncRequestSchema } from './sync.js';

const RIO = 'America/Rio_Branco'; // UTC-5, sem horario de verao
const catalog: Record<string, LessonRule> = {
  'u01.l01': { xp: 20, exerciseCount: 5 },
  'u01.l02': { xp: 30, exerciseCount: 5 },
  'u01.l03': { xp: 100, exerciseCount: 5 },
};
const lessonOf = (id: string) => catalog[id];

let seq = 0;
function lesson(over: Partial<DayLessonEvent> = {}): DayLessonEvent {
  seq += 1;
  return {
    eventId: `e${seq}`,
    lessonId: 'u01.l01',
    late: false,
    durationSeconds: 120,
    effectiveTs: `2026-11-15T15:00:${String(seq % 60).padStart(2, '0')}.000Z`,
    deviceId: 'd1',
    clientSeq: seq,
    serverSeq: seq,
    ...over,
  };
}

const time = (over: Partial<EventTimeInput> = {}): EventTimeInput => ({
  clientTs: '2026-11-15T15:00:00.000Z',
  clientTz: RIO,
  sentAt: '2026-11-15T15:00:30.000Z',
  receivedAt: '2026-11-15T15:00:31.000Z',
  deviceLastEffectiveTs: null,
  accountCreatedAt: '2026-11-01T00:00:00.000Z',
  guestEvent: false,
  ...over,
});

describe('canonicalJson', () => {
  it('ordena chaves recursivamente e ignora undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[2,{"x":2,"y":1}]},"b":1}',
    );
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
  });
});

describe('resolveEventTime', () => {
  it('relogio certo: effectiveTs = clientTs; localDate no fuso do evento', () => {
    const r = resolveEventTime(time());
    expect(r).toMatchObject({
      effectiveTs: '2026-11-15T15:00:00.000Z',
      localDate: '2026-11-15',
      late: false,
      skewCorrected: false,
      clamped: null,
    });
  });

  it('virada de dia em America/Rio_Branco: 04:30Z ainda e o dia anterior; 05:00Z ja e o dia novo', () => {
    const at = (iso: string) =>
      resolveEventTime(time({ clientTs: iso, sentAt: iso, receivedAt: iso })).localDate;
    expect(at('2026-11-16T04:59:59.000Z')).toBe('2026-11-15');
    expect(at('2026-11-16T05:00:00.000Z')).toBe('2026-11-16');
    // o mesmo instante em Sao Paulo (UTC-3) ja e outro dia
    const sp = resolveEventTime(
      time({
        clientTz: 'America/Sao_Paulo',
        clientTs: '2026-11-16T03:00:00.000Z',
        sentAt: '2026-11-16T03:00:00.000Z',
        receivedAt: '2026-11-16T03:00:00.000Z',
      }),
    );
    expect(sp.localDate).toBe('2026-11-16');
  });

  it('relogio 3 h adiantado mas consistente e corrigido pelo skew', () => {
    const r = resolveEventTime(
      time({
        clientTs: '2026-11-15T18:00:00.000Z',
        sentAt: '2026-11-15T18:00:30.000Z',
        receivedAt: '2026-11-15T15:00:31.000Z',
        deviceLastEffectiveTs: '2026-11-15T10:00:00.000Z',
      }),
    );
    expect(r.skewCorrected).toBe(true);
    expect(r.effectiveTs).toBe('2026-11-15T15:00:01.000Z');
    expect(r.clamped).toBeNull();
  });

  it('skew dentro de 2 min nao corrige', () => {
    const r = resolveEventTime(
      time({ sentAt: '2026-11-15T15:00:00.000Z', receivedAt: '2026-11-15T15:01:59.000Z' }),
    );
    expect(r.skewCorrected).toBe(false);
  });

  it('2 dias no futuro (sem skew) vai para receivedAt + 5 min', () => {
    const r = resolveEventTime(time({ clientTs: '2026-11-17T15:00:00.000Z' }));
    expect(r.effectiveTs).toBe('2026-11-15T15:05:31.000Z');
    expect(r.clamped).toBe('upper');
  });

  it('anterior ao LAST_EFFECTIVE_TS do aparelho vai ao limite inferior (menos 5 min)', () => {
    const r = resolveEventTime(
      time({
        clientTs: '2026-11-10T15:00:00.000Z',
        sentAt: '2026-11-15T15:00:30.000Z',
        deviceLastEffectiveTs: '2026-11-15T14:00:00.000Z',
      }),
    );
    expect(r.effectiveTs).toBe('2026-11-15T13:55:00.000Z');
    expect(r.clamped).toBe('lower');
    expect(r.late).toBe(false);
  });

  it('aparelho novo: limite inferior = max(criacao da conta, receivedAt - 7 dias)', () => {
    const old = time({
      clientTs: '2026-10-01T12:00:00.000Z',
      accountCreatedAt: '2026-10-20T00:00:00.000Z',
    });
    expect(resolveEventTime(old).effectiveTs).toBe('2026-11-08T15:00:31.000Z');
    const young = time({
      clientTs: '2026-10-01T12:00:00.000Z',
      accountCreatedAt: '2026-11-14T00:00:00.000Z',
    });
    expect(resolveEventTime(young).effectiveTs).toBe('2026-11-14T00:00:00.000Z');
  });

  it('evento tardio (10 dias, aparelho conhecido) fica LATE; 7 dias ainda nao', () => {
    const base = { deviceLastEffectiveTs: '2026-10-01T00:00:00.000Z' };
    const ten = resolveEventTime(time({ ...base, clientTs: '2026-11-05T15:00:00.000Z' }));
    expect(ten.localDate).toBe('2026-11-05');
    expect(ten.late).toBe(true);
    const seven = resolveEventTime(time({ ...base, clientTs: '2026-11-08T15:00:00.000Z' }));
    expect(seven.late).toBe(false);
    const eight = resolveEventTime(time({ ...base, clientTs: '2026-11-07T15:00:00.000Z' }));
    expect(eight.late).toBe(true);
  });

  it('convidado: janela de 30 dias; alem de 7 dias fica LATE; alem de 30 e limitado', () => {
    const g = { guestEvent: true, deviceLastEffectiveTs: '2026-11-15T12:00:00.000Z' };
    const r20 = resolveEventTime(time({ ...g, clientTs: '2026-10-26T15:00:00.000Z' }));
    expect(r20.effectiveTs).toBe('2026-10-26T15:00:00.000Z');
    expect(r20.late).toBe(true);
    const r40 = resolveEventTime(time({ ...g, clientTs: '2026-10-06T15:00:00.000Z' }));
    expect(r40.effectiveTs).toBe('2026-10-16T15:00:31.000Z');
    expect(r40.clamped).toBe('lower');
  });

  it('LATE usa o "hoje" do fuso do evento (borda de meia-noite em Rio Branco)', () => {
    // recebido 2026-11-16T04:00Z = 15/11 23:00 em Rio Branco; evento de 08/11 local = 7 dias: nao e tardio
    const r = resolveEventTime(
      time({
        clientTs: '2026-11-08T20:00:00.000Z',
        receivedAt: '2026-11-16T04:00:00.000Z',
        sentAt: '2026-11-16T04:00:00.000Z',
        deviceLastEffectiveTs: '2026-10-01T00:00:00.000Z',
      }),
    );
    expect(r.localDate).toBe('2026-11-08');
    expect(r.late).toBe(false);
  });
});

describe('deriveDay', () => {
  it('primeira conclusao rende o XP do catalogo; repeticao no mesmo dia, 20%', () => {
    const day = deriveDay([lesson(), lesson(), lesson()], lessonOf, 20);
    expect(day.entries.map((e) => [e.xp, e.reason])).toEqual([
      [20, 'full'],
      [4, 'repeat'],
      [4, 'repeat'],
    ]);
    expect(day.xp).toBe(28);
    expect(day.lessonsCompleted).toBe(3);
    expect(day.goalMet).toBe(true);
    expect(day.countsForStreak).toBe(true);
  });

  it('licoes diferentes no mesmo dia pagam cheio cada uma', () => {
    const day = deriveDay([lesson(), lesson({ lessonId: 'u01.l02' })], lessonOf, 50);
    expect(day.xp).toBe(50);
    expect(day.goalMet).toBe(true);
  });

  it('teto diario de 500 XP limita o dia e marca capped', () => {
    const events = Array.from({ length: 12 }, () => lesson({ lessonId: 'u01.l03' }));
    const day = deriveDay(events, lessonOf, 20);
    expect(day.xp).toBe(100 + 11 * 20);
    const many = Array.from({ length: 40 }, () => lesson({ lessonId: 'u01.l03' }));
    const capped = deriveDay(many, lessonOf, 20, { ...DEFAULT, dailyXpCap: 150 });
    expect(capped.xp).toBe(150);
    expect(capped.entries.at(-1)).toMatchObject({ xp: 0, reason: 'capped' });
  });

  it('duracao implausivel: 0 XP, nao conta como atividade nem consome a primeira conclusao', () => {
    const fast = lesson({ durationSeconds: 5 });
    const real = lesson();
    const day = deriveDay([fast, real], lessonOf, 20);
    expect(day.entries.find((e) => e.eventId === fast.eventId)).toMatchObject({
      xp: 0,
      reason: 'implausible',
    });
    expect(day.entries.find((e) => e.eventId === real.eventId)).toMatchObject({
      xp: 20,
      reason: 'full',
    });
    expect(day.lessonsCompleted).toBe(1);
    const onlyFast = deriveDay([lesson({ durationSeconds: 14 })], lessonOf, 20);
    expect(onlyFast).toMatchObject({ xp: 0, lessonsCompleted: 0, countsForStreak: false });
  });

  it('evento LATE rende XP mas nao altera meta nem streak', () => {
    const day = deriveDay([lesson({ late: true })], lessonOf, 20);
    expect(day).toMatchObject({
      xp: 20,
      lessonsCompleted: 0,
      goalMet: false,
      countsForStreak: false,
    });
    const mixed = deriveDay(
      [lesson({ late: true }), lesson({ lessonId: 'u01.l02' })],
      lessonOf,
      30,
    );
    expect(mixed).toMatchObject({
      xp: 50,
      lessonsCompleted: 1,
      goalMet: true,
      countsForStreak: true,
    });
  });

  it('licao ausente do catalogo rende 0', () => {
    expect(deriveDay([lesson({ lessonId: 'u09.l09' })], lessonOf, 20).xp).toBe(0);
  });

  it('propriedade: qualquer permutacao dos mesmos eventos da a mesma derivacao', () => {
    const base = [
      lesson({ lessonId: 'u01.l01', effectiveTs: '2026-11-15T10:00:00.000Z' }),
      lesson({ lessonId: 'u01.l01', effectiveTs: '2026-11-15T11:00:00.000Z' }),
      lesson({ lessonId: 'u01.l02', effectiveTs: '2026-11-15T09:00:00.000Z', deviceId: 'd2' }),
      lesson({ lessonId: 'u01.l03', effectiveTs: '2026-11-15T09:00:00.000Z', late: true }),
      lesson({ lessonId: 'u01.l02', effectiveTs: '2026-11-15T12:00:00.000Z', durationSeconds: 1 }),
    ];
    const expected = deriveDay(base, lessonOf, 40);
    const permute = (arr: DayLessonEvent[]): DayLessonEvent[][] =>
      arr.length <= 1
        ? [arr]
        : arr.flatMap((x, i) =>
            permute([...arr.slice(0, i), ...arr.slice(i + 1)]).map((p) => [x, ...p]),
          );
    const byId = (d: ReturnType<typeof deriveDay>) =>
      Object.fromEntries(d.entries.map((e) => [e.eventId, [e.xp, e.reason]]));
    for (const p of permute(base)) {
      const got = deriveDay(p, lessonOf, 40);
      expect({ ...got, entries: byId(got) }).toEqual({ ...expected, entries: byId(expected) });
    }
  });
});

const DEFAULT = {
  streakBackfillDays: 7,
  guestClaimMaxAgeDays: 30,
  repeatXpRate: 0.2,
  dailyXpCap: 500,
  minSecondsPerExercise: 3,
};

describe('meta diaria', () => {
  const goal = (
    n: number,
    localDate: string,
    goalXp: number,
    ts = `2026-11-${10 + n}T12:00:00.000Z`,
  ) => ({
    effectiveTs: ts,
    deviceId: 'd1',
    clientSeq: n,
    serverSeq: n,
    localDate,
    goalXp,
  });
  it('vale a partir do localDate do evento e nao reescreve o passado', () => {
    const events = [goal(1, '2026-11-11', 30), goal(2, '2026-11-14', 10)];
    expect(goalForDay(events, '2026-11-10')).toBe(20);
    expect(goalForDay(events, '2026-11-13')).toBe(30);
    expect(goalForDay(events, '2026-11-14')).toBe(10);
  });
  it('last-writer-wins pela ordem canonica, independe da ordem de chegada', () => {
    const a = goal(1, '2026-11-11', 30);
    const b = goal(2, '2026-11-11', 50);
    expect(currentGoal([a, b])).toBe(50);
    expect(currentGoal([b, a])).toBe(50);
    expect(currentGoal([])).toBe(20);
  });
});

describe('licao e streak', () => {
  it('agrega conclusoes: contagem, melhor nota e primeira/ultima', () => {
    const p = deriveLessonProgress([
      { effectiveTs: '2026-11-15T10:00:00.000Z', exercisesTotal: 5, exercisesCorrect: 3 },
      { effectiveTs: '2026-11-14T10:00:00.000Z', exercisesTotal: 5, exercisesCorrect: 5 },
      { effectiveTs: '2026-11-16T10:00:00.000Z', exercisesTotal: 0, exercisesCorrect: 0 },
    ]);
    expect(p).toEqual({
      completions: 3,
      bestScore: 100,
      firstCompletedAt: '2026-11-14T10:00:00.000Z',
      lastCompletedAt: '2026-11-16T10:00:00.000Z',
    });
    expect(deriveLessonProgress([])).toBeNull();
  });

  it('streak: sequencia, best, e reparo retroativo que junta duas sequencias', () => {
    const days = ['2026-11-10', '2026-11-11', '2026-11-13', '2026-11-14', '2026-11-15'];
    expect(summarizeStreak(days)).toEqual({ current: 3, best: 3, lastDate: '2026-11-15' });
    const repaired = summarizeStreak([...days, '2026-11-12']);
    expect(repaired).toEqual({ current: 6, best: 6, lastDate: '2026-11-15' });
    expect(summarizeStreak([])).toEqual({ current: 0, best: 0, lastDate: null });
  });

  it('streakAsOf: hoje e ontem mantem; dois dias sem lição zera (sem vidas, D2)', () => {
    const s = summarizeStreak(['2026-11-13', '2026-11-14']);
    expect(streakAsOf(s, '2026-11-14').current).toBe(2);
    expect(streakAsOf(s, '2026-11-15').current).toBe(2);
    expect(streakAsOf(s, '2026-11-16')).toMatchObject({ current: 0, best: 2 });
  });
});

describe('SyncRequestSchema', () => {
  const ev = { eventId: '0190a8c0-0000-7000-8000-000000000001' };
  const base = { deviceId: '0190a8c0-0000-7000-8000-0000000000aa', sentAt: '2026-11-15T12:00:00Z' };
  it('aceita 1..100 eventos e rejeita 0 e 101', () => {
    expect(SyncRequestSchema.safeParse({ ...base, events: [ev] }).success).toBe(true);
    expect(SyncRequestSchema.safeParse({ ...base, events: [] }).success).toBe(false);
    expect(SyncRequestSchema.safeParse({ ...base, events: Array(101).fill(ev) }).success).toBe(
      false,
    );
  });
  it('exige eventId valido e rejeita campos extras no envelope', () => {
    expect(SyncRequestSchema.safeParse({ ...base, events: [{ eventId: 'x' }] }).success).toBe(
      false,
    );
    expect(SyncRequestSchema.safeParse({ ...base, extra: 1, events: [ev] }).success).toBe(false);
  });
  it('compareCanonical desempata por deviceId, clientSeq e serverSeq', () => {
    const k = { effectiveTs: 'a', deviceId: 'd', clientSeq: 1, serverSeq: 1 };
    expect(compareCanonical(k, { ...k, serverSeq: 2 })).toBeLessThan(0);
    expect(compareCanonical({ ...k, deviceId: 'e' }, k)).toBeGreaterThan(0);
  });
});

describe('mergeLessonProgress (progresso incremental da licao)', () => {
  const fact = (effectiveTs: string, total: number, correct: number) => ({
    effectiveTs,
    exercisesTotal: total,
    exercisesCorrect: correct,
  });

  it('somar lotes em qualquer divisao e igual a derivar tudo de uma vez', () => {
    const facts = [
      fact('2026-11-10T10:00:00.000Z', 5, 3),
      fact('2026-11-08T09:00:00.000Z', 5, 5),
      fact('2026-11-12T08:00:00.000Z', 0, 0),
      fact('2026-11-11T08:00:00.000Z', 4, 1),
      fact('2026-11-09T22:00:00.000Z', 5, 4),
    ];
    const whole = deriveLessonProgress(facts);
    for (let cut = 0; cut <= facts.length; cut++) {
      const a = facts.slice(0, cut);
      const b = facts.slice(cut);
      expect(mergeLessonProgress(deriveLessonProgress(a), b)).toEqual(whole);
      expect(mergeLessonProgress(deriveLessonProgress(b), a)).toEqual(whole);
    }
  });

  it('sem fatos novos devolve o anterior; sem anterior devolve so o novo; nota null nao apaga a melhor', () => {
    const prev = deriveLessonProgress([fact('2026-11-10T10:00:00.000Z', 5, 5)]);
    expect(mergeLessonProgress(prev, [])).toBe(prev);
    expect(mergeLessonProgress(null, [])).toBeNull();
    expect(mergeLessonProgress(null, [fact('2026-11-10T10:00:00.000Z', 0, 0)])).toMatchObject({
      completions: 1,
      bestScore: null,
    });
    expect(mergeLessonProgress(prev, [fact('2026-11-11T10:00:00.000Z', 0, 0)])).toMatchObject({
      completions: 2,
      bestScore: 100,
    });
  });
});
