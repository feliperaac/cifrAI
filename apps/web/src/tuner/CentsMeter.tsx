import { t } from '../i18n';

const RANGE = 50;
const TICKS = [-50, -25, 0, 25, 50] as const;

const position = (cents: number): number =>
  ((Math.max(-RANGE, Math.min(RANGE, cents)) + RANGE) / (2 * RANGE)) * 100;

/** Medidor visual; a leitura em texto fica ao lado (por isso o conjunto é decorativo para leitores de tela). */
export function CentsMeter({
  cents,
  inTune,
  tolerance = 5,
}: {
  cents: number | null;
  inTune: boolean;
  tolerance?: number;
}) {
  return (
    <div
      className="tuner-meter"
      aria-hidden="true"
      data-active={cents !== null}
      data-in-tune={inTune}
    >
      <div
        className="tuner-meter__zone"
        style={{ width: `${(tolerance * 2 * 100) / (2 * RANGE)}%` }}
      />
      {TICKS.map((tick) => (
        <span
          key={tick}
          className="tuner-meter__tick"
          data-major={tick === 0}
          style={{ left: `${position(tick)}%` }}
        />
      ))}
      {cents !== null && (
        <div className="tuner-meter__needle" style={{ left: `${position(cents)}%` }} />
      )}
      <span className="tuner-meter__end tuner-meter__end--flat">{t('tuner.meter.flat')}</span>
      <span className="tuner-meter__end tuner-meter__end--sharp">{t('tuner.meter.sharp')}</span>
    </div>
  );
}
