import { t, type MessageKey } from '../i18n';

/** "F#3" -> "Fá♯". A oitava fica de fora: para quem aprende, o nome da nota basta. */
export function noteLabel(note: string): string {
  const letter = note.slice(0, 1);
  const sharp = note.charAt(1) === '#' ? '♯' : '';
  return `${t(`tuner.note.${letter}` as MessageKey)}${sharp}`;
}

export const stringName = (n: number): string => t(`tuner.string.${n}` as MessageKey);
