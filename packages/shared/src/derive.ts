import { addDays, daysBetween } from './dates.js';
import { DEFAULT_DAILY_GOAL_XP } from './daily-goal.js';
import { localDateOf } from './events.js';
import { computeStreak } from './streak.js';
import { DAILY_XP_CAP, REPEAT_XP_RATE } from './xp.js';

/**
 * Regras de derivação do servidor (ADR-0002 seções 3 e 4). Tudo aqui é função PURA: o servidor usa
 * como autoridade e o cliente pode usar para estimar. Mudou uma regra? Suba `RULES_VERSION`.
 */
export const RULES_VERSION = 1;

export const GUEST_CLAIM_MAX_AGE_DAYS = 30;
/** Diferença entre relógio do cliente e do servidor tolerada antes de corrigir o lote. */
export const SKEW_TOLERANCE_MS = 2 * 60_000;
/** Folga para o futuro e para trás (por aparelho) nos limites de `effectiveTs`. */
export const CLOCK_SLACK_MS = 5 * 60_000;
/**
 * Duração mínima plausível = exercícios x este valor. É um piso bem conservador (ninguém lê, responde
 * e confirma um exercício em menos de 3 s); serve só para barrar eventos fabricados.
 */
export const MIN_SECONDS_PER_EXERCISE = 3;

export interface DerivationRules {
  streakBackfillDays: number;
  guestClaimMaxAgeDays: number;
  repeatXpRate: number;
  dailyXpCap: number;
  minSecondsPerExercise: number;
}

export const DEFAULT_DERIVATION_RULES: DerivationRules = {
  streakBackfillDays: 7,
  guestClaimMaxAgeDays: GUEST_CLAIM_MAX_AGE_DAYS,
  repeatXpRate: REPEAT_XP_RATE,
  dailyXpCap: DAILY_XP_CAP,
  minSecondsPerExercise: MIN_SECONDS_PER_EXERCISE,
};

/** JSON canônico: chaves ordenadas recursivamente, sem espaços. Base do `payloadHash`. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

// ---------------------------------------------------------------------------------------------
// Tempo efetivo do evento (ADR-0002 seção 3, itens 1 a 3 e 5)
// ---------------------------------------------------------------------------------------------

export interface EventTimeInput {
  clientTs: string;
  clientTz: string;
  /** Relógio do cliente no envio do lote. */
  sentAt: string;
  receivedAt: string;
  /** `SYNC_DEVICES.LAST_EFFECTIVE_TS` do aparelho; null se o aparelho é novo. */
  deviceLastEffectiveTs: string | null;
  accountCreatedAt: string;
  /** Evento trazido por claim de convidado: a janela inferior é `guestClaimMaxAgeDays`. */
  guestEvent: boolean;
}

export interface ResolvedEventTime {
  /** ISO-8601 UTC com milissegundos. */
  effectiveTs: string;
  localDate: string;
  late: boolean;
  skewCorrected: boolean;
  clamped: 'upper' | 'lower' | null;
}

const DAY_MS = 86_400_000;

export function resolveEventTime(
  input: EventTimeInput,
  rules: Pick<
    DerivationRules,
    'streakBackfillDays' | 'guestClaimMaxAgeDays'
  > = DEFAULT_DERIVATION_RULES,
): ResolvedEventTime {
  const received = Date.parse(input.receivedAt);
  const skew = received - Date.parse(input.sentAt);
  const skewCorrected = Math.abs(skew) > SKEW_TOLERANCE_MS;
  const corrected = Date.parse(input.clientTs) + (skewCorrected ? skew : 0);

  const upper = received + CLOCK_SLACK_MS;
  let lower: number;
  if (input.guestEvent) {
    // Convidado: o aparelho nunca sincronizou este fato, então só vale a janela do claim.
    lower = received - rules.guestClaimMaxAgeDays * DAY_MS;
  } else {
    const created = Date.parse(input.accountCreatedAt);
    const deviceFloor =
      input.deviceLastEffectiveTs !== null
        ? Date.parse(input.deviceLastEffectiveTs) - CLOCK_SLACK_MS
        : received - rules.streakBackfillDays * DAY_MS;
    lower = Math.max(created, deviceFloor);
  }
  lower = Math.min(lower, upper);

  const effective = Math.min(Math.max(corrected, lower), upper);
  const clamped = corrected > upper ? 'upper' : corrected < lower ? 'lower' : null;
  const effectiveTs = new Date(effective).toISOString();
  const localDate = localDateOf(effectiveTs, input.clientTz);
  const today = localDateOf(input.receivedAt, input.clientTz);
  return {
    effectiveTs,
    localDate,
    late: daysBetween(localDate, today) > rules.streakBackfillDays,
    skewCorrected,
    clamped,
  };
}

// ---------------------------------------------------------------------------------------------
// Ordem canônica e XP do dia (seção 4)
// ---------------------------------------------------------------------------------------------

export interface CanonicalKey {
  effectiveTs: string;
  deviceId: string;
  clientSeq: number;
  serverSeq: number;
}

/** `(effectiveTs, deviceId, clientSeq, serverSeq)`. `effectiveTs` em ISO com ms (ordem lexicográfica). */
export function compareCanonical(a: CanonicalKey, b: CanonicalKey): number {
  if (a.effectiveTs !== b.effectiveTs) return a.effectiveTs < b.effectiveTs ? -1 : 1;
  if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
  if (a.clientSeq !== b.clientSeq) return a.clientSeq - b.clientSeq;
  return a.serverSeq - b.serverSeq;
}

export interface LessonRule {
  xp: number;
  exerciseCount: number;
}

/** Lição concluída, como lida do log. */
export interface DayLessonEvent extends CanonicalKey {
  eventId: string;
  lessonId: string;
  late: boolean;
  durationSeconds: number;
}

export function isPlausibleDuration(
  durationSeconds: number,
  exerciseCount: number,
  minSecondsPerExercise: number = MIN_SECONDS_PER_EXERCISE,
): boolean {
  return durationSeconds >= exerciseCount * minSecondsPerExercise;
}

export type DayXpReason = 'full' | 'repeat' | 'capped' | 'implausible';

export interface DayLedgerEntry {
  eventId: string;
  xp: number;
  reason: DayXpReason;
}

export interface DayDerivation {
  entries: DayLedgerEntry[];
  /** XP do dia, incluindo eventos tardios (conta para o XP total). */
  xp: number;
  /** Lições plausíveis e não tardias: o que vale para meta e streak. */
  lessonsCompleted: number;
  goalXp: number;
  goalMet: boolean;
  countsForStreak: boolean;
}

/**
 * Deriva um dia local a partir de TODOS os eventos `lesson.completed` dele (por isso é independente
 * da ordem de chegada e dos lotes). Por lição: a primeira conclusão do dia rende o XP do catálogo e as
 * repetições rendem `repeatXpRate`. Depois, o teto diário. Eventos tardios entram no XP mas não na meta
 * nem no streak. Duração implausível = 0 XP e o evento não conta como atividade (aviso no resultado).
 * Lição ausente do catálogo rende 0 XP (não deveria existir no log: o sync a rejeita).
 */
export function deriveDay(
  events: readonly DayLessonEvent[],
  lessonOf: (lessonId: string) => LessonRule | undefined,
  goalXp: number,
  rules: DerivationRules = DEFAULT_DERIVATION_RULES,
): DayDerivation {
  const ordered = [...events].sort(compareCanonical);
  const seenIds = new Set<string>();
  const seenLessons = new Set<string>();
  const entries: DayLedgerEntry[] = [];
  let xp = 0;
  let countedXp = 0;
  let lessonsCompleted = 0;

  for (const event of ordered) {
    if (seenIds.has(event.eventId)) continue;
    seenIds.add(event.eventId);
    const lesson = lessonOf(event.lessonId);
    if (
      !lesson ||
      !isPlausibleDuration(event.durationSeconds, lesson.exerciseCount, rules.minSecondsPerExercise)
    ) {
      entries.push({ eventId: event.eventId, xp: 0, reason: 'implausible' });
      continue;
    }
    const repeated = seenLessons.has(event.lessonId);
    seenLessons.add(event.lessonId);
    const base = repeated ? Math.floor(lesson.xp * rules.repeatXpRate) : lesson.xp;
    const awarded = Math.max(0, Math.min(base, rules.dailyXpCap - xp));
    xp += awarded;
    if (!event.late) {
      countedXp += awarded;
      lessonsCompleted += 1;
    }
    entries.push({
      eventId: event.eventId,
      xp: awarded,
      reason: awarded < base ? 'capped' : repeated ? 'repeat' : 'full',
    });
  }

  return {
    entries,
    xp,
    lessonsCompleted,
    goalXp,
    goalMet: goalXp > 0 && countedXp >= goalXp,
    // "1 lição ou meta atingida": meta atingida implica XP de lição, então 1 lição basta.
    countsForStreak: lessonsCompleted >= 1,
  };
}

// ---------------------------------------------------------------------------------------------
// Meta diária
// ---------------------------------------------------------------------------------------------

export interface GoalEventRecord extends CanonicalKey {
  /** Data local do evento: a meta vale a partir dela. */
  localDate: string;
  goalXp: number;
}

/** Meta vigente em `date`: o último `daily_goal.set` (ordem canônica) com `localDate <= date`. */
export function goalForDay(
  events: readonly GoalEventRecord[],
  date: string,
  fallback: number = DEFAULT_DAILY_GOAL_XP,
): number {
  let goal = fallback;
  for (const event of [...events].sort(compareCanonical)) {
    if (event.localDate <= date) goal = event.goalXp;
  }
  return goal;
}

/** Meta atual: a do último `daily_goal.set` em ordem canônica, qualquer que seja o dia (last-writer-wins). */
export function currentGoal(
  events: readonly GoalEventRecord[],
  fallback: number = DEFAULT_DAILY_GOAL_XP,
): number {
  const ordered = [...events].sort(compareCanonical);
  return ordered.length === 0 ? fallback : ordered[ordered.length - 1]!.goalXp;
}

// ---------------------------------------------------------------------------------------------
// Lição e streak
// ---------------------------------------------------------------------------------------------

export interface LessonCompletionFact {
  effectiveTs: string;
  exercisesTotal: number;
  exercisesCorrect: number;
}

export interface LessonProgressDerivation {
  completions: number;
  /** 0 a 100; null se nenhuma conclusão tinha exercícios com nota. */
  bestScore: number | null;
  firstCompletedAt: string;
  lastCompletedAt: string;
}

export function deriveLessonProgress(
  facts: readonly LessonCompletionFact[],
): LessonProgressDerivation | null {
  if (facts.length === 0) return null;
  let best: number | null = null;
  let first = facts[0]!.effectiveTs;
  let last = first;
  for (const fact of facts) {
    if (fact.exercisesTotal > 0) {
      const score = Math.round((100 * fact.exercisesCorrect) / fact.exercisesTotal);
      best = best === null ? score : Math.max(best, score);
    }
    if (fact.effectiveTs < first) first = fact.effectiveTs;
    if (fact.effectiveTs > last) last = fact.effectiveTs;
  }
  return {
    completions: facts.length,
    bestScore: best,
    firstCompletedAt: first,
    lastCompletedAt: last,
  };
}

/**
 * Soma novas conclusões a um progresso já derivado. É exatamente `deriveLessonProgress` sobre
 * (antigas + novas), porque contagem, máximo e mínimo/máximo de instantes são associativos e o log só
 * cresce (cada evento entra uma vez, pela idempotência por `eventId`): dispensa reler o histórico.
 */
export function mergeLessonProgress(
  previous: LessonProgressDerivation | null,
  added: readonly LessonCompletionFact[],
): LessonProgressDerivation | null {
  const delta = deriveLessonProgress(added);
  if (!delta) return previous;
  if (!previous) return delta;
  const best =
    previous.bestScore === null
      ? delta.bestScore
      : delta.bestScore === null
        ? previous.bestScore
        : Math.max(previous.bestScore, delta.bestScore);
  return {
    completions: previous.completions + delta.completions,
    bestScore: best,
    firstCompletedAt:
      delta.firstCompletedAt < previous.firstCompletedAt
        ? delta.firstCompletedAt
        : previous.firstCompletedAt,
    lastCompletedAt:
      delta.lastCompletedAt > previous.lastCompletedAt
        ? delta.lastCompletedAt
        : previous.lastCompletedAt,
  };
}

export interface StreakSummary {
  /** Dias consecutivos terminando em `lastDate` (não depende de "hoje"). */
  current: number;
  best: number;
  lastDate: string | null;
}

/** Resume o streak a partir dos dias com `COUNTS_FOR_STREAK = 1`. */
export function summarizeStreak(days: readonly string[]): StreakSummary {
  if (days.length === 0) return { current: 0, best: 0, lastDate: null };
  const lastDate = [...days].sort().pop()!;
  const { current, best } = computeStreak(
    days.map((localDate) => ({ localDate })),
    lastDate,
  );
  return { current, best, lastDate };
}

/**
 * Streak visto de `today`: a sequência segue viva se o último dia ativo é hoje ou ontem (um dia sem
 * lição ainda não zera). Sem vidas nem "congelar" no MVP (D2): faltou um dia inteiro, zera.
 */
export function streakAsOf(summary: StreakSummary, today: string): StreakSummary {
  if (summary.lastDate === null) return summary;
  const alive = summary.lastDate >= addDays(today, -1);
  return { ...summary, current: alive ? summary.current : 0 };
}
