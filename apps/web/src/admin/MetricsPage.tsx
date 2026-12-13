import { useMemo, useState } from 'react';
import { BarChart } from './BarChart';
import { getAdminSession } from './adminSession';
import { num } from './format';
import { ta, type AdminMessageKey } from './messages';
import { fillDays, rangeOf, type Measure } from './metricsData';
import { QueryBoundary } from './QueryBoundary';
import { useAdminQuery } from './useAdminQuery';

const MEASURES: { id: Measure; label: AdminMessageKey }[] = [
  { id: 'activeUsers', label: 'admin.metrics.activeUsers' },
  { id: 'signups', label: 'admin.metrics.signups' },
  { id: 'lessonsCompleted', label: 'admin.metrics.lessonsCompleted' },
  { id: 'xp', label: 'admin.metrics.xp' },
];
const RANGES: { days: number; label: AdminMessageKey }[] = [
  { days: 7, label: 'admin.metrics.range7' },
  { days: 30, label: 'admin.metrics.range30' },
  { days: 90, label: 'admin.metrics.range90' },
];

export function MetricsPage() {
  const [days, setDays] = useState(30);
  const [measure, setMeasure] = useState<Measure>('activeUsers');
  const [asTable, setAsTable] = useState(false);
  const range = useMemo(() => rangeOf(days), [days]);
  const { state, reload } = useAdminQuery(
    () => getAdminSession().api.metrics(range),
    `${range.from}|${range.to}`,
  );
  const measureLabel = ta(
    MEASURES.find((m) => m.id === measure)?.label ?? 'admin.metrics.activeUsers',
  );

  return (
    <section aria-labelledby="adm-metrics-title" className="adm-section">
      <h1 id="adm-metrics-title" className="adm-h1">
        {ta('admin.metrics.title')}
      </h1>
      <div className="adm-filters">
        <div role="group" aria-label={ta('admin.metrics.measure')} className="adm-tabs">
          {MEASURES.map((m) => (
            <button
              key={m.id}
              type="button"
              className="adm-tab"
              aria-pressed={measure === m.id}
              onClick={() => setMeasure(m.id)}
            >
              {ta(m.label)}
            </button>
          ))}
        </div>
        <div role="group" aria-label={ta('admin.metrics.range')} className="adm-tabs">
          {RANGES.map((r) => (
            <button
              key={r.days}
              type="button"
              className="adm-tab"
              aria-pressed={days === r.days}
              onClick={() => setDays(r.days)}
            >
              {ta(r.label)}
            </button>
          ))}
        </div>
      </div>
      <QueryBoundary
        state={state}
        onRetry={reload}
        isEmpty={(d) => d.days.length === 0}
        emptyMessage={ta('admin.metrics.empty')}
      >
        {(data) => {
          const points = fillDays(data, measure);
          const total = points.reduce((sum, p) => sum + p.value, 0);
          return (
            <div className="adm-block">
              <p className="adm-kpi">
                <span className="adm-kpi__value">{num(total)}</span>
                <span className="adm-kpi__label">
                  {measureLabel} · {ta('admin.metrics.total').toLowerCase()}
                </span>
              </p>
              {asTable ? (
                <table className="adm-table">
                  <caption className="sr-only">{measureLabel}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{ta('admin.metrics.day')}</th>
                      <th scope="col" className="adm-table__num">
                        {measureLabel}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {points.map((p) => (
                      <tr key={p.day}>
                        <th scope="row">{p.day}</th>
                        <td className="adm-table__num">{num(p.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <BarChart points={points} measureLabel={measureLabel} />
              )}
              <p className="adm-muted">{ta('admin.metrics.utc')}</p>
              <button
                type="button"
                className="btn"
                data-variant="secondary"
                onClick={() => setAsTable((v) => !v)}
              >
                {ta(asTable ? 'admin.metrics.chart' : 'admin.metrics.table')}
              </button>
            </div>
          );
        }}
      </QueryBoundary>
    </section>
  );
}
