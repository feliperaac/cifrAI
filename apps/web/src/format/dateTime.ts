import { DISPLAY_TIME_ZONE } from '../config';

/** Data e hora legíveis no fuso de exibição (America/Rio_Branco); o banco e a API guardam UTC. */
export function formatDateTime(iso: string, timeZone: string = DISPLAY_TIME_ZONE): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}
