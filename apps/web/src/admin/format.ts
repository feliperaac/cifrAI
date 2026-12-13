import { DISPLAY_TIME_ZONE } from '../config';
import { formatDateTime } from '../format/dateTime';

export const dt = (iso: string | null): string => (iso === null ? '-' : formatDateTime(iso));

export const num = (n: number): string => new Intl.NumberFormat('pt-BR').format(n);

export function mmss(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** `HH:mm` no fuso de exibição. */
export function timeOf(ms: number): string {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone: DISPLAY_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(ms));
}
