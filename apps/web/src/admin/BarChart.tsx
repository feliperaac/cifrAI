import { num } from './format';
import { ta } from './messages';
import { shortDay, type DayPoint } from './metricsData';

const W = 600;
const H = 180;
const PAD = { top: 18, right: 8, bottom: 22, left: 8 };

interface BarChartProps {
  points: DayPoint[];
  measureLabel: string;
}

/**
 * Barras em SVG puro (sem biblioteca): um único tom da paleta, eixo em zero, rótulo direto no maior valor e
 * nas pontas do período. O resumo vai em `aria-label` e a tabela completa fica a um botão de distância.
 */
export function BarChart({ points, measureLabel }: BarChartProps) {
  const max = Math.max(1, ...points.map((p) => p.value));
  const total = points.reduce((sum, p) => sum + p.value, 0);
  const peak = points.reduce(
    (best, p) => (p.value > best.value ? p : best),
    points[0] ?? { day: '', value: 0 },
  );
  const first = points[0];
  const last = points[points.length - 1];
  const slot = (W - PAD.left - PAD.right) / Math.max(1, points.length);
  const barW = Math.max(2, slot * 0.7);
  const plotH = H - PAD.top - PAD.bottom;
  const summary = ta('admin.metrics.chartLabel', {
    measure: measureLabel,
    from: first?.day ?? '',
    to: last?.day ?? '',
    total: num(total),
    max: num(peak.value),
    maxDay: peak.day,
  });

  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={summary} className="adm-chart">
      <title>{summary}</title>
      <line
        x1={PAD.left}
        x2={W - PAD.right}
        y1={H - PAD.bottom}
        y2={H - PAD.bottom}
        stroke="var(--color-border)"
        strokeWidth="2"
      />
      {points.map((p, i) => {
        const h = (p.value / max) * plotH;
        const x = PAD.left + i * slot + (slot - barW) / 2;
        return (
          <rect
            key={p.day}
            x={x}
            y={H - PAD.bottom - h}
            width={barW}
            height={p.value > 0 ? Math.max(h, 2) : 0}
            rx="2"
            fill="var(--color-primary)"
          >
            <title>{`${p.day}: ${num(p.value)}`}</title>
          </rect>
        );
      })}
      {peak.value > 0 && (
        <text
          x={Math.min(
            W - PAD.right,
            Math.max(PAD.left, PAD.left + points.indexOf(peak) * slot + slot / 2),
          )}
          y={PAD.top - 6}
          textAnchor="middle"
          className="adm-chart__label"
        >
          {num(peak.value)}
        </text>
      )}
      {first !== undefined && (
        <text x={PAD.left} y={H - 6} textAnchor="start" className="adm-chart__axis">
          {shortDay(first.day)}
        </text>
      )}
      {last !== undefined && last !== first && (
        <text x={W - PAD.right} y={H - 6} textAnchor="end" className="adm-chart__axis">
          {shortDay(last.day)}
        </text>
      )}
    </svg>
  );
}
