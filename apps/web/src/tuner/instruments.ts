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
};

export const INSTRUMENT_IDS: readonly InstrumentId[] = ['guitar', 'bass'];

export const instrumentLabel = (id: InstrumentId): string => t(`tuner.instrument.${id}`);

export const stringNameOf = (instrument: InstrumentId, n: number): string =>
  t((instrument === 'bass' ? `tuner.bass.string.${n}` : `tuner.string.${n}`) as MessageKey);
