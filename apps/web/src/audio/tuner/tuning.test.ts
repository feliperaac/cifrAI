import { describe, expect, it } from 'vitest';
import { STANDARD_TUNING_HZ } from '../chordNotes';
import {
  centsBetween,
  clampA4,
  isHarmonicJump,
  foldOctave,
  isInTune,
  nearestNote,
  nearestString,
  STANDARD_STRINGS,
  TunerTracker,
} from './tuning';

describe('afinação padrão', () => {
  it('6 cordas E2 A2 D3 G3 B3 E4 coerentes com STANDARD_TUNING_HZ', () => {
    expect(STANDARD_STRINGS.map((s) => s.note)).toEqual(['E2', 'A2', 'D3', 'G3', 'B3', 'E4']);
    STANDARD_STRINGS.forEach((s, i) => {
      expect(Math.abs(centsBetween(s.frequency, STANDARD_TUNING_HZ[i] ?? 1))).toBeLessThan(0.2);
    });
    expect(STANDARD_STRINGS[0]?.frequency).toBeCloseTo(82.41, 2);
  });

  it('cents e nota mais próxima', () => {
    expect(centsBetween(880, 440)).toBeCloseTo(1200, 6);
    expect(nearestNote(440).note).toBe('A4');
    const n = nearestNote(110 * 2 ** (7 / 1200));
    expect(n.note).toBe('A2');
    expect(n.cents).toBeCloseTo(7, 6);
    expect(nearestNote(466.16).note).toBe('A#4');
  });

  it('corda mais próxima; fora de 300 cents devolve null', () => {
    expect(nearestString(83)?.number).toBe(6);
    expect(nearestString(330)?.number).toBe(1);
    expect(nearestString(200)?.number).toBe(3);
    expect(nearestString(1000)).toBeNull();
  });

  it('afinado dentro de ±5 cents (configurável)', () => {
    expect(isInTune(4.9)).toBe(true);
    expect(isInTune(-5)).toBe(true);
    expect(isInTune(5.1)).toBe(false);
    expect(isInTune(8, 10)).toBe(true);
  });

  it('foldOctave', () => {
    expect(foldOctave(1210)).toEqual({ cents: 10, folded: true });
    expect(foldOctave(-1190)).toEqual({ cents: 10, folded: true });
    expect(foldOctave(40).folded).toBe(false);
  });
});

describe('TunerTracker', () => {
  const g3 = STANDARD_STRINGS[3]?.frequency ?? 196;
  const at = (c: number) => g3 * 2 ** (c / 1200);

  it('só mostra após minReadings e mediana ignora outlier isolado', () => {
    const t = new TunerTracker();
    expect(t.push(at(0))).toBeNull();
    expect(t.push(at(0))).toBeNull();
    expect(t.push(at(0))?.targetString?.number).toBe(3);
    t.push(at(2));
    const s = t.push(at(40)); // pulo isolado
    expect(s).not.toBeNull();
    expect(Math.abs(s?.cents ?? 99)).toBeLessThan(3);
  });

  it('suaviza jitter: ruído de ±4 cents vira variação bem menor', () => {
    const t = new TunerTracker();
    const jitter = [4, -4, 3, -3, 4, -4, 2, -2, 4, -4, 3, -3];
    const outs = jitter.map((j) => t.push(at(10 + j))?.cents).filter((c) => c !== undefined);
    const tail = outs.slice(-6);
    expect(Math.max(...tail) - Math.min(...tail)).toBeLessThan(6);
    expect(tail.every((c) => Math.abs(c - 10) < 5)).toBe(true);
  });

  it('histerese: entra em ±5 e só sai acima de 8', () => {
    const t = new TunerTracker({ minReadings: 1, window: 1 });
    expect(t.push(at(6))?.inTune).toBe(false);
    expect(t.push(at(4))?.inTune).toBe(true);
    expect(t.push(at(7))?.inTune).toBe(true);
    expect(t.push(at(9))?.inTune).toBe(false);
    expect(t.push(at(7))?.inTune).toBe(false);
  });

  it('segura a nota por releaseAfter leituras nulas e depois zera', () => {
    const t = new TunerTracker({ releaseAfter: 3 });
    for (let i = 0; i < 4; i += 1) t.push(at(0));
    expect(t.push(null)).not.toBeNull();
    expect(t.push(null)).not.toBeNull();
    expect(t.push(null)).toBeNull();
  });

  it('troca de corda: aceita só depois de leituras coerentes', () => {
    const t = new TunerTracker();
    for (let i = 0; i < 4; i += 1) t.push(at(0));
    const d3 = STANDARD_STRINGS[2]?.frequency ?? 146.83;
    // Não apaga a tela: segura a corda anterior até 3 leituras coerentes da nova.
    expect(t.push(d3)?.targetString?.number).toBe(3);
    expect(t.push(d3)?.targetString?.number).toBe(3);
    const s = t.push(d3);
    expect(s?.targetString?.number).toBe(4);
    expect(s?.targetString?.note).toBe('D3');
    expect(s?.cents).toBeCloseTo(0, 3);
  });

  it('leituras alternando entre oitavas não apagam a tela nem trocam de corda (F3-07)', () => {
    const e4 = STANDARD_STRINGS[5]?.frequency ?? 329.63;
    const t = new TunerTracker();
    for (let i = 0; i < 4; i += 1) t.push(e4);
    const outs = [e4 / 2, e4, e4 / 2, e4 / 2, e4, e4 / 2, e4, e4].map((f) => t.push(f));
    for (const o of outs) {
      expect(o).not.toBeNull();
      expect(o?.targetString?.number).toBe(1);
      expect(Math.abs(o?.cents ?? 99)).toBeLessThan(1);
    }
  });

  it('salto de ~oitava só é aceito após octaveCommit leituras coerentes; 12ª idem', () => {
    const e2 = STANDARD_STRINGS[0]?.frequency ?? 82.41;
    for (const jump of [2, 3]) {
      const t = new TunerTracker({ octaveCommit: 6 });
      for (let i = 0; i < 4; i += 1) t.push(e2);
      for (let i = 0; i < 5; i += 1) expect(t.push(e2 * jump)?.targetString?.number).toBe(6);
      // 2x = 1200 cents: D3 +200 seria o resultado ingênuo; 3x ~ B3 (corda 2).
      expect(t.push(e2 * jump)?.targetString?.number).not.toBe(6);
    }
  });

  it('outliers incoerentes isolados não apagam nem zeram o histórico', () => {
    const t = new TunerTracker();
    for (let i = 0; i < 4; i += 1) t.push(at(0));
    for (const f of [at(300), at(-250), at(500), at(-400)]) {
      const s = t.push(f);
      expect(s?.targetString?.number).toBe(3);
    }
    expect(t.push(at(2))?.targetString?.number).toBe(3);
  });

  it('referência A4 (430..450): alvos e nota seguem o A4, 440 continua o padrão', () => {
    const a2 = STANDARD_STRINGS[1]?.frequency ?? 110;
    const t432 = new TunerTracker({ a4Hz: 432 });
    const f = a2 * (432 / 440);
    let s = null;
    for (let i = 0; i < 4; i += 1) s = t432.push(f);
    expect(s?.targetString?.number).toBe(5);
    expect(s?.cents).toBeCloseTo(0, 3);
    expect(s?.inTune).toBe(true);
    expect(s?.note).toBe('A2');
    expect(s?.targetFrequency).toBeCloseTo(f, 6);
    // Mesma frequência contra A4 = 440: 31,8 cents baixo.
    t432.setReferencePitch(440);
    s = t432.push(f);
    expect(s?.cents).toBeCloseTo(1200 * Math.log2(432 / 440), 3);
    expect(clampA4(Number.NaN)).toBe(440);
    expect(clampA4(420)).toBe(430);
    expect(clampA4(455)).toBe(450);
    expect(clampA4(441.4)).toBe(441);
  });

  it('isHarmonicJump reconhece 1 oitava, 12ª e 2 oitavas', () => {
    expect(isHarmonicJump(1200)).toBe(true);
    expect(isHarmonicJump(-1190)).toBe(true);
    expect(isHarmonicJump(1902)).toBe(true);
    expect(isHarmonicJump(2400)).toBe(true);
    expect(isHarmonicJump(500)).toBe(false);
    expect(isHarmonicJump(700)).toBe(false);
  });

  it('modo manual: mede contra a corda escolhida e dobra erro de oitava', () => {
    const t = new TunerTracker({ target: 6, minReadings: 1, window: 1 });
    const e2 = STANDARD_STRINGS[0]?.frequency ?? 82.41;
    const s = t.push(e2 * 2 * 2 ** (8 / 1200));
    expect(s?.targetString?.number).toBe(6);
    expect(s?.octaveFolded).toBe(true);
    expect(s?.cents).toBeCloseTo(8, 3);
    const far = new TunerTracker({ target: 6, minReadings: 1, window: 1 }).push(
      STANDARD_STRINGS[1]?.frequency ?? 110,
    );
    expect(far?.cents).toBeGreaterThan(400);
    expect(far?.inTune).toBe(false);
  });
});

describe('TunerTracker: ataque da palhetada (com RMS)', () => {
  const E4 = STANDARD_STRINGS[5]?.frequency ?? 329.63;
  const cents = (c: number) => E4 * 2 ** (c / 1200);

  it('sem RMS o comportamento é o de sempre (sem tratamento)', () => {
    const t = new TunerTracker({ target: 'auto' });
    for (let i = 0; i < 3; i += 1) t.push(cents(8));
    expect(t.push(cents(8))?.cents).toBeCloseTo(8, 3);
    expect(t.settling).toBe(false);
  });

  it('ignora leituras logo após a subida de volume e mantém a nota anterior na tela', () => {
    const t = new TunerTracker({ target: 'auto' });
    t.push(null, 0.004);
    for (let i = 0; i < 10; i += 1) t.push(cents(-1), 0.05);
    expect(t.push(cents(9), 0.2)?.cents).toBeCloseTo(-1, 3);
    expect(t.settling).toBe(true);
    for (let i = 0; i < 3; i += 1) expect(t.push(cents(9), 0.15)?.cents).toBeCloseTo(-1, 3);
    // Fim do trecho ignorado: a leitura volta a entrar.
    let last = t.push(cents(3), 0.1);
    for (let i = 0; i < 4; i += 1) last = t.push(cents(3), 0.09);
    expect(t.settling).toBe(false);
    expect(last?.cents).toBeCloseTo(3, 1);
  });

  it('sem nota anterior fica sem leitura (a UI mostra "ouvindo") até o fim do ataque', () => {
    const t = new TunerTracker({ target: 'auto' });
    for (let i = 0; i < 3; i += 1) t.push(null, 0.004);
    for (let i = 0; i < 5; i += 1) {
      expect(t.push(cents(8), 0.2), `leitura ${i}`).toBeNull();
      expect(t.settling || i === 4).toBe(true);
    }
    let shown = null;
    for (let i = 0; i < 3; i += 1) shown = t.push(cents(3), 0.1);
    expect(shown?.cents).toBeCloseTo(3, 1);
  });

  it('5 palhetadas em 3 s: quadro f0/3 aceito no ataque nunca mostra a 5ª corda nem apaga a tela', () => {
    const t = new TunerTracker({ target: 'auto' });
    const shown: (number | null)[] = [];
    let blank = 0;
    const feed = (f: number | null, rms: number) => {
      const st = t.push(f, rms);
      shown.push(st?.targetString?.number ?? null);
      if (st === null && shown.some((n) => n !== null)) blank += 1;
    };
    // Cada palhetada a cada ~0,6 s (14 quadros de ~43 ms): ataque f0/3 (aceito, 0,87), 615 Hz, depois sustain.
    for (let i = 0; i < 4; i += 1) feed(cents(1), 0.02);
    for (let pluck = 0; pluck < 5; pluck += 1) {
      feed(109.8, 0.21);
      feed(pluck % 2 === 0 ? 615 : null, 0.15);
      for (let k = 0; k < 12; k += 1)
        feed(k % 5 === 4 ? null : cents(4 - k * 0.4), 0.06 - k * 0.003);
    }
    expect(shown.filter((n) => n === 5)).toHaveLength(0);
    expect(blank).toBe(0);
    expect(shown.at(-1)).toBe(1);
  });
});
