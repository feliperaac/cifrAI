import { describe, expect, it } from 'vitest';
import { STANDARD_TUNING_HZ } from '../chordNotes';
import {
  centsBetween,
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
    expect(t.push(d3)).toBeNull();
    t.push(d3);
    const s = t.push(d3);
    expect(s?.targetString?.number).toBe(4);
    expect(s?.targetString?.note).toBe('D3');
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
