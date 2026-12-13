import { useCallback, useEffect, useState } from 'react';
import {
  AudioError,
  playChordFromGesture,
  playNoteFromGesture,
  retainAudio,
  stopAudio,
  type AudioFailure,
} from '../session';
import { createReferenceTone } from './referenceTone';
import type { FretMode, InstrumentId } from './tuning';

export interface ReferenceToneControls {
  /** Corda ativa durante a janela de repetições (violão 1..6, baixo 1..4), ou null. */
  playingString: number | null;
  /** Instrumento da corda ativa (null quando nada toca). */
  playingInstrument?: InstrumentId | null;
  error: AudioFailure | null;
  /** Chamar direto do onClick/onKeyDown (gesto do usuário). Instrumento padrão: 'guitar'. */
  playString: (stringNumber: number, instrument?: InstrumentId, fret?: FretMode) => void;
  stop: () => void;
}

/** Ver contrato e decisões no topo de `referenceTone.ts`. */
export function useReferenceTone(): ReferenceToneControls {
  const [playing, setPlaying] = useState<{ string: number; instrument: InstrumentId } | null>(null);
  const [error, setError] = useState<AudioFailure | null>(null);
  const [{ tone, setAlive }] = useState(() => {
    let alive = true;
    const created = createReferenceTone({
      pluck: (note) =>
        note.chord === null
          ? playNoteFromGesture(note.frequency, { velocity: 0.9, lowEnd: true })
          : playChordFromGesture(note.chord, { velocity: 0.9 }),
      silence: stopAudio,
      onEnded: () => {
        if (alive) setPlaying(null);
      },
      onError: (reason) => {
        if (!alive) return;
        setPlaying(null);
        setError(reason instanceof AudioError ? reason.reason : 'failed');
      },
    });
    return { tone: created, setAlive: (value: boolean) => (alive = value) };
  });

  useEffect(() => {
    setAlive(true);
    const release = retainAudio();
    return () => {
      setAlive(false);
      tone.dispose();
      release();
    };
  }, [tone, setAlive]);

  const playString = useCallback(
    (stringNumber: number, instrument: InstrumentId = 'guitar', fret: FretMode = 'open') => {
      setError(null);
      if (tone.play(stringNumber, instrument, fret))
        setPlaying({ string: stringNumber, instrument });
    },
    [tone],
  );

  const stop = useCallback(() => {
    tone.stop();
    setPlaying(null);
  }, [tone]);

  return {
    playingString: playing?.string ?? null,
    playingInstrument: playing?.instrument ?? null,
    error,
    playString,
    stop,
  };
}
