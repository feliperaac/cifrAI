import { describe, expect, it } from 'vitest';
import { REVIEW_CARD_IDS, isKnownReviewCardId } from './review-cards.js';
import {
  SM2_MAX_INTERVAL_DAYS,
  applyGrade,
  extendCard,
  replayCard,
  type CardGradeEvent,
  type CardState,
} from './sm2.js';

const DAY = 86_400_000;
const T0 = Date.parse('2026-11-01T12:00:00.000Z');
const at = (days: number, extraMs = 0) => new Date(T0 + days * DAY + extraMs).toISOString();
const DEV_A = '0190a000-0000-7000-8000-00000000000a';
const DEV_B = '0190a000-0000-7000-8000-00000000000b';

let serverSeq = 0;
const ev = (
  grade: number,
  effectiveTs: string,
  over: Partial<CardGradeEvent> = {},
): CardGradeEvent => ({
  grade,
  effectiveTs,
  deviceId: DEV_A,
  clientSeq: 1,
  serverSeq: (serverSeq += 1),
  ...over,
});

const shuffle = <T>(items: T[], rnd: () => number): T[] => {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
};
const lcg = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};

describe('applyGrade (SM-2 simplificado)', () => {
  it('cartao novo: 1 dia, depois 6 dias, depois intervalo x facilidade', () => {
    const c1 = applyGrade(null, 5, at(0));
    expect(c1).toMatchObject({ repetitions: 1, intervalDays: 1, easiness: 2.6 });
    expect(c1.dueAt).toBe(at(1));
    expect(c1.lastReviewedAt).toBe(at(0));
    const c2 = applyGrade(c1, 5, at(1));
    expect(c2).toMatchObject({ repetitions: 2, intervalDays: 6, easiness: 2.7 });
    const c3 = applyGrade(c2, 5, at(7));
    expect(c3).toMatchObject({ repetitions: 3, intervalDays: 17, easiness: 2.8 });
    expect(c3.dueAt).toBe(at(24));
  });

  it('nota 4 mantem a facilidade; nota 3 a reduz', () => {
    expect(applyGrade(null, 4, at(0)).easiness).toBe(2.5);
    expect(applyGrade(null, 3, at(0)).easiness).toBe(2.36);
  });

  it('erro (nota < 3) reinicia repeticoes, volta a 1 dia e nao altera a facilidade', () => {
    let c = applyGrade(null, 5, at(0));
    c = applyGrade(c, 5, at(1));
    const failed = applyGrade(c, 2, at(7));
    expect(failed).toMatchObject({ repetitions: 0, intervalDays: 1, easiness: c.easiness });
    expect(failed.dueAt).toBe(at(8));
    const back = applyGrade(failed, 4, at(8));
    expect(back).toMatchObject({ repetitions: 1, intervalDays: 1 });
    expect(applyGrade(back, 4, at(9)).intervalDays).toBe(6);
  });

  it('facilidade nunca passa de 1,3 para baixo e o intervalo tem teto', () => {
    let c: CardState | null = null;
    for (let i = 0; i < 30; i++) c = applyGrade(c, 3, at(i));
    expect(c!.easiness).toBe(1.3);
    let big: CardState | null = null;
    for (let i = 0; i < 40; i++) big = applyGrade(big, 5, at(i));
    expect(big!.intervalDays).toBe(SM2_MAX_INTERVAL_DAYS);
  });

  it('rejeita nota invalida', () => {
    expect(() => applyGrade(null, 6, at(0))).toThrow(RangeError);
    expect(() => applyGrade(null, -1, at(0))).toThrow(RangeError);
    expect(() => applyGrade(null, 2.5, at(0))).toThrow(RangeError);
  });
});

describe('replayCard: ordem canonica e determinismo', () => {
  const history = [
    ev(5, at(0), { clientSeq: 1 }),
    ev(4, at(1), { clientSeq: 2 }),
    ev(1, at(7), { clientSeq: 3 }),
    ev(5, at(8), { clientSeq: 4 }),
    ev(3, at(9), { clientSeq: 5 }),
    ev(5, at(10), { clientSeq: 6, deviceId: DEV_B }),
  ];

  it('vazio -> sem cartao', () => {
    expect(replayCard([])).toBeNull();
  });

  it('qualquer permutacao das mesmas notas da o mesmo cartao', () => {
    const expected = replayCard(history);
    expect(expected).not.toBeNull();
    for (let seed = 1; seed <= 200; seed++) {
      expect(replayCard(shuffle(history, lcg(seed)))).toEqual(expected);
    }
  });

  it('a ordem importa de verdade (SM-2 nao e comutativo): o replay nao e a ordem de chegada', () => {
    const early = ev(5, at(0));
    const late = ev(1, at(1));
    const canonical = replayCard([early, late]);
    const arrival = applyGrade(applyGrade(null, 1, late.effectiveTs), 5, early.effectiveTs);
    expect(canonical).not.toEqual(arrival);
  });

  it('empate de instante desempata por deviceId, clientSeq e serverSeq', () => {
    const t = at(3);
    const a = ev(5, t, { deviceId: DEV_A, clientSeq: 2 });
    const b = ev(1, t, { deviceId: DEV_B, clientSeq: 1 });
    const c = ev(4, t, { deviceId: DEV_A, clientSeq: 1 });
    const expected = replayCard([c, a, b]);
    expect(replayCard([b, a, c])).toEqual(expected);
    expect(replayCard([a, b, c])).toEqual(expected);
  });

  it('em qualquer numero de lotes: estendendo ou refazendo, o resultado e o mesmo da dobra completa', () => {
    const expected = replayCard(history);
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = lcg(seed);
      const order = shuffle(history, rnd);
      // fatia a ordem de chegada em lotes de tamanhos aleatorios
      const batches: CardGradeEvent[][] = [];
      for (let i = 0; i < order.length;) {
        const size = 1 + Math.floor(rnd() * 3);
        batches.push(order.slice(i, i + size));
        i += size;
      }
      let state: CardState | null = null;
      const seen: CardGradeEvent[] = [];
      for (const batch of batches) {
        seen.push(...batch);
        // Mesma estrategia do servidor: tenta somar; se algum evento e anterior ao ultimo, refaz o log do cartao.
        state = extendCard(state, batch) ?? replayCard(seen);
      }
      expect(state).toEqual(expected);
    }
  });

  it('extendCard: evento anterior ou empatado com o ultimo exige replay (null)', () => {
    const base = applyGrade(null, 5, at(5));
    expect(extendCard(base, [ev(4, at(4))])).toBeNull();
    expect(extendCard(base, [ev(4, at(5))])).toBeNull();
    expect(extendCard(null, [ev(4, at(5))])).toBeNull();
    expect(extendCard(base, [ev(4, at(6))])).not.toBeNull();
    expect(extendCard(base, [])).toBe(base);
  });
});

describe('catalogo de cartoes', () => {
  it('um cartao por acorde do catalogo, com prefixo chord.', () => {
    expect(REVIEW_CARD_IDS).toContain('chord.em');
    expect(REVIEW_CARD_IDS).toHaveLength(10);
    for (const id of REVIEW_CARD_IDS) expect(id).toMatch(/^[a-z][a-z0-9.-]{0,63}$/);
  });
  it('ids fora do catalogo nao existem', () => {
    expect(isKnownReviewCardId('chord.em')).toBe(true);
    expect(isKnownReviewCardId('em')).toBe(false);
    expect(isKnownReviewCardId('chord.zz')).toBe(false);
  });
});
