import { useEffect, useState } from 'react';
import type { MicErrorCode } from '../audio/tuner';
import {
  useReferenceTone as useDefaultReferenceTone,
  type ReferenceToneControls,
} from '../audio/tuner/useReferenceTone';
import { CheckIcon } from '../components/ui/CheckIcon';
import { Button } from '../components/ui/Button';
import { tp, t, type MessageKey } from '../i18n';
import { CentsMeter } from './CentsMeter';
import { Headstock } from './Headstock';
import { INSTRUMENT_IDS, instrumentLabel, stringNameOf } from './instruments';
import { noteLabel } from './noteLabel';
import { usePrefersReducedMotion } from './usePrefersReducedMotion';
import { useTuner, type UseTunerOptions } from './useTuner';

export interface TunerScreenProps {
  tunerOptions?: UseTunerOptions;
  /** Injeção para testes. */
  useReferenceTone?: () => ReferenceToneControls;
}

const ERROR_KEYS: Record<MicErrorCode, MessageKey> = {
  'permission-denied': 'tuner.error.permission-denied',
  'no-device': 'tuner.error.no-device',
  'insecure-context': 'tuner.error.insecure-context',
  'device-busy': 'tuner.error.device-busy',
  unsupported: 'tuner.error.unsupported',
  failed: 'tuner.error.failed',
};

const TONE_ERROR_KEYS = {
  unsupported: 'tuner.tone.unsupported',
  suspended: 'tuner.tone.suspended',
  failed: 'tuner.tone.failed',
} as const satisfies Record<string, MessageKey>;

const formatCents = (cents: number): string => {
  const rounded = Math.round(cents);
  return `${rounded > 0 ? '+' : rounded < 0 ? '−' : ''}${Math.abs(rounded)}`;
};

const ArrowIcon = ({ up }: { up: boolean }) => (
  <svg
    viewBox="0 0 24 24"
    width="1.25em"
    height="1.25em"
    fill="none"
    stroke="currentColor"
    strokeWidth="3"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
  >
    {up ? <path d="M12 19V5M5 12l7-7 7 7" /> : <path d="M12 5v14M5 12l7 7 7-7" />}
  </svg>
);

/** Leitura em voz alta só quando a categoria muda (corda + baixa/afinada/alta), com folga de 800 ms. */
function useLiveMessage(category: string | null, message: string): string {
  const [spoken, setSpoken] = useState<{ category: string; message: string } | null>(null);
  useEffect(() => {
    if (category === null) return;
    const id = window.setTimeout(() => setSpoken({ category, message }), 800);
    return () => window.clearTimeout(id);
  }, [category, message]);
  return category !== null && spoken?.category === category ? spoken.message : '';
}

export function TunerScreen({ tunerOptions, useReferenceTone }: TunerScreenProps) {
  const tuner = useTuner(tunerOptions);
  const tone = (useReferenceTone ?? useDefaultReferenceTone)();
  const reducedMotion = usePrefersReducedMotion();
  const { instrument } = tuner;
  const isBass = instrument === 'bass';
  const listening = tuner.status === 'listening';
  const hasReading = listening && tuner.cents !== null && tuner.note !== null;

  const direction = !hasReading
    ? null
    : tuner.inTune
      ? 'inTune'
      : (tuner.cents ?? 0) < 0
        ? 'low'
        : 'high';
  const targetName = tuner.targetString
    ? stringNameOf(instrument, tuner.targetString.number)
    : tuner.note
      ? noteLabel(tuner.note)
      : '';
  const liveCategory = !listening
    ? null
    : direction === null
      ? 'rest'
      : `${tuner.targetString?.number ?? tuner.note}:${direction}`;
  const liveText = useLiveMessage(
    liveCategory === null ? null : `${liveCategory}`,
    direction === null
      ? t('tuner.rest')
      : tp(`tuner.live.${direction}` as MessageKey, { name: targetName }),
  );

  const turnOn = () => {
    tone.stop();
    void tuner.start();
  };

  const toneError = tone.error === null ? null : t(TONE_ERROR_KEYS[tone.error]);

  return (
    <section aria-labelledby="page-title" className="flex flex-col gap-4 py-4">
      <header className="flex flex-col gap-1">
        <h1 id="page-title" className="font-display text-2xl font-extrabold">
          {t('tuner.title')}
        </h1>
        <p className="m-0 text-muted">{t('tuner.description')}</p>
      </header>

      <div role="group" aria-labelledby="tuner-instrument-label" className="flex flex-col gap-2">
        <h2 id="tuner-instrument-label" className="sr-only">
          {t('tuner.instrument.label')}
        </h2>
        <div className="tuner-segmented">
          {INSTRUMENT_IDS.map((id) => (
            <button
              key={id}
              type="button"
              className="tuner-chip"
              aria-pressed={instrument === id}
              onClick={() => {
                if (id === instrument) return;
                tone.stop();
                tuner.setInstrument(id);
              }}
            >
              {instrumentLabel(id)}
            </button>
          ))}
        </div>
        {isBass && (
          <div className="tuner-bass-tip">
            <p className="m-0 font-semibold">{t('tuner.bass.tip')}</p>
            <button
              type="button"
              role="switch"
              aria-checked={tuner.twelfthFret}
              className="tuner-switch"
              onClick={() => tuner.setTwelfthFret(!tuner.twelfthFret)}
            >
              <span className="tuner-switch__track" aria-hidden="true">
                <span className="tuner-switch__thumb" />
              </span>
              {t('tuner.bass.fret12')}
            </button>
            <p className="m-0 text-sm text-muted">
              {tuner.twelfthFret ? t('tuner.bass.fret12.on') : t('tuner.bass.fret12.off')}
            </p>
          </div>
        )}
      </div>

      <div className="card tuner-panel" data-variant="raised">
        {tuner.status === 'error' && tuner.error !== null ? (
          <div role="alert" className="flex flex-col items-start gap-3">
            <p className="m-0 font-display text-lg font-bold text-danger">
              {t('tuner.error.title')}
            </p>
            <p className="m-0">{t(ERROR_KEYS[tuner.error])}</p>
            <Button onClick={turnOn}>{t('ui.retry')}</Button>
          </div>
        ) : !listening ? (
          <div className="flex flex-col items-start gap-3">
            <p className="m-0 text-muted">
              {tuner.status === 'starting' ? t('tuner.starting') : t('tuner.idle')}
            </p>
            <Button fullWidth loading={tuner.status === 'starting'} onClick={turnOn}>
              {t('tuner.start')}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="tuner-readout" data-in-tune={direction === 'inTune'}>
              {hasReading &&
              tuner.note !== null &&
              tuner.cents !== null &&
              tuner.frequency !== null ? (
                <>
                  <p
                    className="tuner-note"
                    aria-label={`${t('tuner.noteLabel')}: ${noteLabel(tuner.note)}`}
                  >
                    {noteLabel(tuner.note)}
                  </p>
                  <p className="m-0 font-bold">
                    {tuner.targetString
                      ? tp('tuner.stringLabel', {
                          n: tuner.targetString.number,
                          name: stringNameOf(instrument, tuner.targetString.number),
                        })
                      : ''}
                  </p>
                  <p className="tuner-numbers m-0 text-muted">
                    {tp('tuner.hz', { hz: tuner.frequency.toFixed(1).replace('.', ',') })}
                    {' · '}
                    {tp('tuner.centsReadout', { cents: formatCents(tuner.cents) })}
                  </p>
                </>
              ) : (
                <p className="tuner-rest">{t('tuner.rest')}</p>
              )}
            </div>

            <CentsMeter cents={hasReading ? tuner.cents : null} inTune={direction === 'inTune'} />

            <p className="tuner-verdict" data-direction={direction ?? 'none'}>
              {direction === 'inTune' && (
                <>
                  <CheckIcon />
                  {t('tuner.inTune')}
                </>
              )}
              {direction === 'low' && (
                <>
                  <ArrowIcon up />
                  {t('tuner.low')}
                </>
              )}
              {direction === 'high' && (
                <>
                  <ArrowIcon up={false} />
                  {t('tuner.high')}
                </>
              )}
            </p>

            <Button variant="secondary" fullWidth onClick={() => void tuner.stop()}>
              {t('tuner.stop')}
            </Button>
          </div>
        )}
        <p className="m-0 mt-3 text-sm text-muted">{t('tuner.privacy')}</p>
      </div>

      <div role="group" aria-labelledby="tuner-target-label" className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 id="tuner-target-label" className="m-0 font-display text-lg font-bold">
            {t('tuner.target.label')}
          </h2>
          <button
            type="button"
            className="tuner-chip"
            aria-pressed={tuner.target === 'auto'}
            onClick={() => tuner.setTarget('auto')}
          >
            {t('tuner.target.auto')}
          </button>
        </div>
        <Headstock
          instrument={instrument}
          target={tuner.target}
          detected={hasReading ? (tuner.targetString?.number ?? null) : null}
          direction={direction}
          cents={hasReading ? tuner.cents : null}
          reducedMotion={reducedMotion}
          playingTone={tone.playingInstrument === instrument ? tone.playingString : null}
          toneBlocked={listening}
          onSelect={(n) => tuner.setTarget(n)}
          onTone={(n) => {
            if (listening) return;
            if (tone.playingString === n && tone.playingInstrument === instrument) tone.stop();
            else tone.playString(n, instrument);
          }}
        />
      </div>

      <div className="flex flex-col gap-2">
        <p className="m-0 text-sm text-muted">
          {listening ? t('tuner.tone.micOn') : t('tuner.tone.hint')}
        </p>
        {isBass && tuner.twelfthFret && (
          <p className="m-0 text-sm text-muted">{t('tuner.bass.toneNote')}</p>
        )}
        {tone.playingString !== null && (
          <Button variant="ghost" onClick={tone.stop}>
            {t('tuner.tone.stop')}
          </Button>
        )}
        {toneError !== null && (
          <p role="alert" className="m-0 text-sm text-danger">
            {toneError}
          </p>
        )}
      </div>

      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveText}
      </div>
    </section>
  );
}
