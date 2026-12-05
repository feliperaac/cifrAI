/**
 * Tom de referência das 6 cordas (F3-02), para afinar por ouvido.
 *
 * API pública (consumida pela UI do afinador):
 *
 *   const { playString, stop, playingString, error } = useReferenceTone();
 *   playString(6)  // chamar DIRETO no onClick/onKeyDown (gesto do usuário)
 *   playString(4, 'bass')  // baixo: 4..1 = E1 A1 D2 G2 (instrumento padrão: 'guitar')
 *   stop()
 *   - playingString: 1..6 | null; fica ativo durante toda a janela de repetições e volta a
 *     null no fim da janela ou no stop().
 *   - error: 'unsupported' | 'suspended' | 'failed' | null
 *   - tocar a mesma corda de novo recomeça a contagem; outra corda troca (uma por vez).
 *
 * Decisões:
 * - Som: a MESMA voz Karplus-Strong dos exercícios (webAudioEngine via session): a corda solta
 *   é tocada como um "acorde" de uma só nota (`playChordFromGesture`), sem síntese duplicada.
 *   O engine abafa (fade de 60 ms) o que estiver soando antes de cada pluck: sem clique e
 *   sem duas cordas juntas.
 * - Como o pluck decai, a corda é rededilhada a cada 2,5 s, 5 vezes no total (~12,5 s), ou até
 *   stop(). Tempo suficiente para girar a tarraxa e comparar, sem soar para sempre.
 * - Baixo: nota solta via `engine.playNote(freq, { lowEnd: true })`: mesma síntese Karplus-Strong,
 *   voz sem micro-desafinação e saturação suave (`lowEnd.ts`) que cria harmônicos audíveis em
 *   alto-falante de celular (o E1, 41 Hz, não sai por eles). Só dá para validar de fato no ouvido.
 * - Frequências: as de `chordNotes` (STANDARD_TUNING_HZ), as mesmas dos acordes; diferem de
 *   `STANDARD_STRINGS` em < 0,2 cent.
 * - O timer só dispara repetições; nada aqui depende de precisão de tempo (não é metrônomo).
 */
import type { ChordFrets } from '../chordNotes';
import { INSTRUMENTS, type InstrumentId } from './tuning';

export const REPEAT_INTERVAL_MS = 2500;
export const REPEAT_COUNT = 5;

export interface ReferenceNote {
  instrument: InstrumentId;
  stringNumber: number;
  /** Frequência exata da corda solta (Hz). */
  frequency: number;
  /** Violão: acorde de uma nota (síntese dos exercícios). Baixo: null (usa `frequency`). */
  chord: ChordFrets | null;
}

export interface ReferenceToneDeps {
  /** Dedilha a nota (síntese compartilhada). Deve ser chamada sincronamente no gesto. */
  pluck: (note: ReferenceNote) => Promise<void>;
  /** Abafa tudo que está soando. */
  silence: () => void;
  onEnded?: (stringNumber: number) => void;
  onError?: (reason: unknown) => void;
  intervalMs?: number;
  repeats?: number;
}

export interface ReferenceTone {
  /** Toca a corda (violão 1..6, baixo 1..4) e agenda as repetições; false se inválida. */
  play(stringNumber: number, instrument?: InstrumentId): boolean;
  stop(): void;
  dispose(): void;
}

/** Corda solta N (1..6) como acorde de uma nota; as demais mudas (-1). */
export function openStringChord(stringNumber: number): ChordFrets | null {
  if (!Number.isInteger(stringNumber) || stringNumber < 1 || stringNumber > 6) return null;
  return { frets: Array.from({ length: 6 }, (_, i) => (i === 6 - stringNumber ? 0 : -1)) };
}

export function createReferenceTone(deps: ReferenceToneDeps): ReferenceTone {
  const interval = deps.intervalMs ?? REPEAT_INTERVAL_MS;
  const repeats = deps.repeats ?? REPEAT_COUNT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let session = 0;

  const clear = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };

  function play(stringNumber: number, instrument: InstrumentId = 'guitar'): boolean {
    const target = INSTRUMENTS[instrument].strings.find((s) => s.number === stringNumber);
    if (target === undefined) return false;
    const note: ReferenceNote = {
      instrument,
      stringNumber,
      frequency: target.frequency,
      chord: instrument === 'guitar' ? openStringChord(stringNumber) : null,
    };
    clear();
    const mine = ++session;
    let done = 0;
    const fail = (reason: unknown): void => {
      if (session !== mine) return;
      clear();
      session += 1;
      deps.onError?.(reason);
    };
    const pluck = (): void => {
      done += 1;
      deps.pluck(note).catch(fail);
      timer = setTimeout(() => {
        if (session !== mine) return;
        if (done >= repeats) {
          session += 1;
          deps.onEnded?.(stringNumber);
          return;
        }
        pluck();
      }, interval);
    };
    pluck();
    return true;
  }

  function stop(): void {
    clear();
    session += 1;
    deps.silence();
  }

  return { play, stop, dispose: stop };
}
