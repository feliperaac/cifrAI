import type { InstrumentId } from '../audio/tuner';
import { t, type MessageKey } from '../i18n';

/**
 * Posição das tarraxas no headstock, de cima para baixo, vistas de frente com o braço para baixo.
 * Violão 3+3: a corda mais grave de cada lado fica na tarraxa mais próxima do braço (6 à esquerda,
 * 1 à direita), então as cordas descem para os postes sem se cruzar. Baixo 2+2: mesma regra, com
 * a geometria do violão (menos estados novos e alvos de toque maiores que 4 em linha).
 */
export const HEADSTOCK_LAYOUT: Record<
  InstrumentId,
  { left: readonly number[]; right: readonly number[] }
> = {
  guitar: { left: [4, 5, 6], right: [3, 2, 1] },
  bass: { left: [3, 4], right: [2, 1] },
  bass5: { left: [3, 4, 5], right: [2, 1] },
  bass6: { left: [4, 5, 6], right: [3, 2, 1] },
};

/** Primeiro nível do seletor: família do instrumento. */
export const FAMILY_IDS = ['guitar', 'bass'] as const;
/** Segundo nível (só no baixo): quantidade de cordas. */
export const BASS_VARIANTS: readonly { id: InstrumentId; count: 4 | 5 | 6 }[] = [
  { id: 'bass', count: 4 },
  { id: 'bass5', count: 5 },
  { id: 'bass6', count: 6 },
];

const STORAGE_KEY = 'cifrai.tuner.instrument';
const VALID: readonly string[] = ['guitar', 'bass', 'bass5', 'bass6'];

/** Lê o instrumento salvo; o valor antigo 'bass' continua válido (4 cordas). */
export function loadInstrument(): InstrumentId {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw && VALID.includes(raw) ? (raw as InstrumentId) : 'guitar';
  } catch {
    return 'guitar';
  }
}

export function saveInstrument(id: InstrumentId): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, id);
  } catch {
    /* sem armazenamento: segue sem persistir */
  }
}

export const variantLabel = (id: InstrumentId): string =>
  t(`tuner.instrument.${id === 'bass' ? 'bass4' : id}` as MessageKey);

export const instrumentLabel = (id: InstrumentId): string => t(`tuner.instrument.${id}`);

export const stringNameOf = (instrument: InstrumentId, n: number): string =>
  t(
    (instrument === 'guitar'
      ? `tuner.string.${n}`
      : `tuner.${instrument === 'bass' ? 'bass' : instrument}.string.${n}`) as MessageKey,
  );
