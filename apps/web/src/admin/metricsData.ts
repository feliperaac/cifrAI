import type { AdminMetricsResponse } from '@cifrai/shared';

export type Measure = 'signups' | 'activeUsers' | 'xp' | 'lessonsCompleted';
export interface DayPoint {
  day: string;
  value: number;
}

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Janela de `days` dias terminando hoje (UTC), no formato do contrato (`AAAA-MM-DD`). */
export function rangeOf(days: number, nowMs: number = Date.now()): { from: string; to: string } {
  const to = iso(nowMs);
  return { from: iso(Date.parse(`${to}T00:00:00Z`) - (days - 1) * DAY_MS), to };
}

/** O servidor omite dias sem atividade: completa com zero para o eixo ser contínuo. */
export function fillDays(res: AdminMetricsResponse, measure: Measure): DayPoint[] {
  const byDay = new Map(res.days.map((d) => [d.day, d[measure]]));
  const out: DayPoint[] = [];
  for (
    let t = Date.parse(`${res.from}T00:00:00Z`);
    t <= Date.parse(`${res.to}T00:00:00Z`);
    t += DAY_MS
  ) {
    const day = iso(t);
    out.push({ day, value: byDay.get(day) ?? 0 });
  }
  return out;
}

export const shortDay = (day: string): string => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
