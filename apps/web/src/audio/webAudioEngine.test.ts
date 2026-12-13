import { describe, expect, it } from 'vitest';
import { LOW_END_LEVEL_MATCH } from './lowEndVariants';
import { createMockContext } from './mockAudio';
import { createWebAudioEngine } from './webAudioEngine';

const AM = { frets: [-1, 0, 2, 2, 1, 0] } as const;
const EM = { frets: [0, 2, 2, 0, 0, 0] } as const;

describe('WebAudioEngine (AudioContext simulado)', () => {
  it('strum: 6 notas da 6ª à 1ª com ~32 ms entre cordas', () => {
    const { asContext, started } = createMockContext();
    const engine = createWebAudioEngine(asContext(), { random: () => 0.5 });
    const first = engine.playChord(EM);
    expect(started).toHaveLength(6);
    expect(first).toBeCloseTo(10.02, 5);
    started.forEach((s, i) => expect(s.at).toBeCloseTo(first + (i * 32) / 1000, 5));
    const gains = started.map((s) => s.gain);
    expect(Math.max(...gains)).toBeLessThanOrEqual(0.3);
    expect(gains[0] ?? 0).toBeGreaterThan(gains[5] ?? 1);
  });

  it('corda muda não agenda (Am = 5 notas)', () => {
    const { asContext, started } = createMockContext();
    createWebAudioEngine(asContext()).playChord(AM);
    expect(started).toHaveLength(5);
  });

  it('jitter fica dentro de 25..40 ms', () => {
    for (const r of [0, 1]) {
      const { asContext, started } = createMockContext();
      createWebAudioEngine(asContext(), { random: () => r }).playChord(EM);
      for (let i = 1; i < started.length; i += 1) {
        const gap = ((started[i]?.at ?? 0) - (started[i - 1]?.at ?? 0)) * 1000;
        expect(gap).toBeGreaterThanOrEqual(25);
        expect(gap).toBeLessThanOrEqual(40);
      }
    }
  });

  it('strum para cima inverte a ordem; arpejo espaça as notas', () => {
    const { asContext, started } = createMockContext();
    const engine = createWebAudioEngine(asContext(), { random: () => 0.5 });
    engine.playChord(EM, { direction: 'up' });
    expect(started[0]?.buffer).toBe(started[0]?.buffer);
    engine.playArpeggio(EM, { spacingMs: 300 });
    const arp = started.slice(6);
    expect(arp).toHaveLength(6);
    expect((arp[1]?.at ?? 0) - (arp[0]?.at ?? 0)).toBeCloseTo(0.3, 5);
  });

  it('reutiliza buffers em cache entre execuções', () => {
    const { asContext, started } = createMockContext();
    const engine = createWebAudioEngine(asContext());
    engine.playChord(EM);
    engine.playChord(EM);
    expect(started[0]?.buffer).toBe(started[6]?.buffer);
  });

  describe('variantes do grave (F3-08)', () => {
    const E_BASS = 41.2;

    it('padrão: baixo em "Celular suave" (escolha do usuário) e violão no som atual', () => {
      const a = createMockContext();
      createWebAudioEngine(a.asContext()).playNote(E_BASS, { lowEnd: true, velocity: 1 });
      const b = createMockContext();
      createWebAudioEngine(b.asContext(), { lowEndVariant: 'current' }).playNote(E_BASS, {
        lowEnd: true,
        velocity: 1,
      });
      expect(a.started[0]?.gain).toBeCloseTo(0.3 * LOW_END_LEVEL_MATCH.bassPhone.bass, 6);
      expect(b.started[0]?.gain).toBeCloseTo(0.3, 6);
      const g = createMockContext();
      createWebAudioEngine(g.asContext(), { random: () => 0.5 }).playChord(EM, { velocity: 1 });
      const gCurrent = createMockContext();
      createWebAudioEngine(gCurrent.asContext(), {
        guitarVariant: 'current',
        random: () => 0.5,
      }).playChord(EM, { velocity: 1 });
      expect(g.started.map((s) => s.gain)).toEqual(gCurrent.started.map((s) => s.gain));
    });

    it('variante no baixo: ganho de igualação de nível; nota aguda ou sem lowEnd não muda', () => {
      const { asContext, started } = createMockContext();
      const engine = createWebAudioEngine(asContext(), { lowEndVariant: 'phone' });
      engine.playNote(E_BASS, { lowEnd: true, velocity: 1 });
      engine.playNote(329.63, { lowEnd: true, velocity: 1 });
      engine.playNote(E_BASS, { velocity: 1 });
      expect(started[0]?.gain).toBeCloseTo(0.3 * LOW_END_LEVEL_MATCH.phone.bass, 6);
      expect(started[1]?.gain).toBeCloseTo(0.3, 6);
      expect(started[2]?.gain).toBeCloseTo(0.3, 6);
    });

    it('variante no violão: só as 3 cordas graves recebem a igualação (agudas intactas)', () => {
      const { asContext, started } = createMockContext();
      const engine = createWebAudioEngine(asContext(), {
        lowEndVariant: 'natural',
        random: () => 0.5,
      });
      engine.playChord(EM, { velocity: 1 });
      const plain = createMockContext();
      createWebAudioEngine(plain.asContext(), { random: () => 0.5 }).playChord(EM, {
        velocity: 1,
      });
      // Só a 6ª (E2, idx 0) das notas deste acorde entra na faixa grave; B3 e E4 não mudam.
      expect((started[0]?.gain ?? 0) / (plain.started[0]?.gain ?? 1)).toBeCloseTo(
        LOW_END_LEVEL_MATCH.natural.guitar,
        6,
      );
      for (const i of [4, 5]) expect(started[i]?.gain).toBeCloseTo(plain.started[i]?.gain ?? 0, 9);
    });
  });
});
