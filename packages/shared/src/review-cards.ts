import { CHORD_CATALOG } from './chord-catalog.js';

/**
 * Catalogo de cartoes de revisao (F1-10). Decisao minima e conservadora: so ha cartao para o que ja existe
 * como dado estavel, os acordes de `CHORD_CATALOG`. O id do cartao e `chord.<id do acorde>` (ex.: `chord.em`),
 * que cabe no formato `^[a-z][a-z0-9.-]{0,63}$` do evento `review.graded`. Ids so entram por adicao e nunca
 * sao reutilizados (CLAUDE.md secao 5); acorde removido do catalogo deve ficar como aposentado, nao sumir.
 * Cartoes de cifras de musicas (progressoes) aguardam decisao pedagogica (ver ADR-0002, emenda F1-10).
 */
export const CHORD_CARD_PREFIX = 'chord.';

export const chordCardId = (chordId: string): string => `${CHORD_CARD_PREFIX}${chordId}`;

const CARD_IDS: ReadonlySet<string> = new Set(CHORD_CATALOG.map((c) => chordCardId(c.id)));

export const REVIEW_CARD_IDS: readonly string[] = [...CARD_IDS];

export const isKnownReviewCardId = (cardId: string): boolean => CARD_IDS.has(cardId);
