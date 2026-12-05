import { compareCanonical, type CanonicalKey } from './derive.js';

/**
 * SM-2 simplificado para cartoes de cifras e acordes (ADR-0002 item 4, F1-10). Funcoes PURAS: o servidor e
 * a autoridade e o cliente pode usar as mesmas para estimar offline. Mudou uma regra? Suba `RULES_VERSION`.
 *
 * SM-2 NAO e comutativo (o resultado depende da ordem das notas). Por isso a projecao nunca e "aplique
 * quando chegar": o estado de um cartao e sempre a dobra (`replayCard`) das notas na ordem canonica
 * `(effectiveTs, deviceId, clientSeq, serverSeq)`. Isso torna a projecao independente da ordem e dos lotes.
 */
export const SM2_INITIAL_EASINESS = 2.5;
export const SM2_MIN_EASINESS = 1.3;
/** Nota minima que conta como acerto (0 a 2 reiniciam o cartao). */
export const SM2_PASS_GRADE = 3;
export const SM2_FIRST_INTERVAL_DAYS = 1;
export const SM2_SECOND_INTERVAL_DAYS = 6;
/** Teto de seguranca do intervalo (a coluna comporta mais; um ano ja e muito para um acorde). */
export const SM2_MAX_INTERVAL_DAYS = 365;

const DAY_MS = 86_400_000;

export interface CardState {
  /** Fator de facilidade, com 2 casas (coluna `NUMBER(4,2)`). */
  easiness: number;
  intervalDays: number;
  repetitions: number;
  /** ISO-8601 UTC com milissegundos. */
  dueAt: string;
  lastReviewedAt: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Aplica UMA nota (0 a 5) a um cartao em `effectiveTs`. Cartao novo (`null`) comeca com facilidade 2,5.
 * Erro (nota < 3): zera as repeticoes e volta a 1 dia, sem mexer na facilidade (como no SM-2 original).
 * Acerto: intervalos 1, 6 e depois `round(intervalo * facilidade)`; a facilidade sobe/desce pela nota
 * (piso 1,3) e e arredondada a 2 casas a cada passo para casar com a coluna e ficar deterministica.
 */
export function applyGrade(state: CardState | null, grade: number, effectiveTs: string): CardState {
  if (!Number.isInteger(grade) || grade < 0 || grade > 5) {
    throw new RangeError('nota deve ser inteiro de 0 a 5');
  }
  const easiness = state?.easiness ?? SM2_INITIAL_EASINESS;
  let next: Pick<CardState, 'easiness' | 'intervalDays' | 'repetitions'>;
  if (grade < SM2_PASS_GRADE) {
    next = { easiness, intervalDays: SM2_FIRST_INTERVAL_DAYS, repetitions: 0 };
  } else {
    const repetitions = (state?.repetitions ?? 0) + 1;
    const miss = 5 - grade;
    const nextEasiness = Math.max(
      SM2_MIN_EASINESS,
      round2(easiness + (0.1 - miss * (0.08 + miss * 0.02))),
    );
    const intervalDays =
      repetitions === 1
        ? SM2_FIRST_INTERVAL_DAYS
        : repetitions === 2
          ? SM2_SECOND_INTERVAL_DAYS
          : Math.min(
              SM2_MAX_INTERVAL_DAYS,
              Math.round((state?.intervalDays ?? SM2_SECOND_INTERVAL_DAYS) * nextEasiness),
            );
    next = { easiness: nextEasiness, intervalDays, repetitions };
  }
  return {
    ...next,
    dueAt: new Date(new Date(effectiveTs).getTime() + next.intervalDays * DAY_MS).toISOString(),
    lastReviewedAt: effectiveTs,
  };
}

export interface CardGradeEvent extends CanonicalKey {
  grade: number;
}

/** Estado do cartao a partir de TODAS as notas dele, na ordem canonica (qualquer ordem de entrada). */
export function replayCard(events: readonly CardGradeEvent[]): CardState | null {
  let state: CardState | null = null;
  for (const e of [...events].sort(compareCanonical)) {
    state = applyGrade(state, e.grade, e.effectiveTs);
  }
  return state;
}

/**
 * Soma notas NOVAS a um estado ja projetado, quando e seguro: todas posteriores ao ultimo `lastReviewedAt`
 * (estritamente; empate de instante decide pela ordem canonica, que o estado nao guarda). Caso contrario
 * devolve `null` e quem chama precisa de `replayCard` com o log do cartao.
 */
export function extendCard(
  state: CardState | null,
  added: readonly CardGradeEvent[],
): CardState | null {
  if (added.length === 0) return state;
  const sorted = [...added].sort(compareCanonical);
  if (state === null || sorted[0]!.effectiveTs <= state.lastReviewedAt) return null;
  let next: CardState = state;
  for (const e of sorted) next = applyGrade(next, e.grade, e.effectiveTs);
  return next;
}
