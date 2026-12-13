import { useEffect, useRef, useState } from 'react';
import type { InstrumentId, MicErrorCode } from '../audio/tuner';
import { isBassInstrument } from '../audio/tuner/tuning';
import {
  useReferenceTone as useDefaultReferenceTone,
  type ReferenceToneControls,
} from '../audio/tuner/useReferenceTone';
import { CheckIcon } from '../components/ui/CheckIcon';
import { Button } from '../components/ui/Button';
import { tp, t, type MessageKey } from '../i18n';
import { CentsMeter } from './CentsMeter';
import { TunerAdvanced } from './TunerAdvanced';
import { Headstock } from './Headstock';
import {
  BASS_VARIANTS,
  FAMILY_IDS,
  instrumentLabel,
  stringNameOf,
  variantLabel,
} from './instruments';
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
  const [bassHelpOpen, setBassHelpOpen] = useState(false);
  const [toneBlockedTap, setToneBlockedTap] = useState(false);
  const { instrument } = tuner;
  const isBass = isBassInstrument(instrument);
  const lastBassRef = useRef<InstrumentId>(isBass ? instrument : 'bass');
  useEffect(() => {
    if (isBassInstrument(instrument)) lastBassRef.current = instrument;
  }, [instrument]);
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
    setToneBlockedTap(false);
    void tuner.start();
  };

  const toneError = tone.error === null ? null : t(TONE_ERROR_KEYS[tone.error]);

  const showToneBar =
    (listening && toneBlockedTap) || tone.playingString !== null || toneError !== null;

  return (
    <section aria-labelledby="page-title" className="tuner-screen" data-instrument={instrument}>
      <header className="sr-only">
        <h1 id="page-title">{t('tuner.title')}</h1>
        <p>{t('tuner.description')}</p>
      </header>

      <div role="group" aria-labelledby="tuner-instrument-label" className="tuner-config">
        <h2 id="tuner-instrument-label" className="sr-only">
          {t('tuner.instrument.label')}
        </h2>
        <div className="tuner-segmented">
          {FAMILY_IDS.map((family) => {
            const pressed = family === 'bass' ? isBass : !isBass;
            return (
              <button
                key={family}
                type="button"
                className="tuner-chip"
                aria-pressed={pressed}
                onClick={() => {
                  if (pressed) return;
                  tone.stop();
                  tuner.setInstrument(family === 'bass' ? lastBassRef.current : 'guitar');
                }}
              >
                {instrumentLabel(family)}
              </button>
            );
          })}
        </div>
        {isBass && (
          <div
            role="group"
            aria-label={t('tuner.bass.count.label')}
            className="tuner-segmented tuner-segmented--3"
          >
            {BASS_VARIANTS.map(({ id, count }) => (
              <button
                key={id}
                type="button"
                className="tuner-chip"
                aria-pressed={instrument === id}
                aria-label={variantLabel(id)}
                onClick={() => {
                  if (id === instrument) return;
                  tone.stop();
                  tuner.setInstrument(id);
                }}
              >
                {count}
              </button>
            ))}
          </div>
        )}
        {isBass && (
          <div className="tuner-bass-tip">
            <div className="tuner-bass-tip__row">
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
              <button
                type="button"
                className="tuner-chip tuner-chip--ghost"
                aria-expanded={bassHelpOpen}
                aria-controls="tuner-bass-help"
                onClick={() => setBassHelpOpen((open) => !open)}
              >
                {t('tuner.bass.help')}
              </button>
            </div>
            <div id="tuner-bass-help" hidden={!bassHelpOpen} className="tuner-bass-tip__help">
              <p className="m-0 font-semibold">{t('tuner.bass.tip')}</p>
              <p className="m-0 text-sm text-muted">
                {tuner.twelfthFret ? t('tuner.bass.fret12.on') : t('tuner.bass.fret12.off')}
              </p>
              {instrument !== 'bass' && (
                <p className="m-0 text-sm text-muted">{t('tuner.bass.lowB')}</p>
              )}
              {tuner.twelfthFret && (
                <p className="m-0 text-sm text-muted">{t('tuner.bass.toneNote')}</p>
              )}
            </div>
          </div>
        )}
      </div>

      <div role="group" aria-labelledby="tuner-target-label" className="tuner-target">
        <div className="tuner-target__head">
          <h2 id="tuner-target-label" className="m-0 font-display text-base font-bold">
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
            if (listening) {
              setToneBlockedTap(true);
              return;
            }
            if (tone.playingString === n && tone.playingInstrument === instrument) tone.stop();
            else if (isBass) tone.playString(n, instrument, tuner.twelfthFret ? 'twelfth' : 'open');
            else tone.playString(n, instrument);
          }}
        />
      </div>

      {showToneBar && (
        <div className="tuner-tonebar">
          {listening && toneBlockedTap && (
            <p className="m-0 text-sm text-muted">{t('tuner.tone.micOn')}</p>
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
      )}

      <div
        className="card tuner-dock"
        data-variant="raised"
        data-status={tuner.status}
        role="group"
        aria-label={t('tuner.reading.label')}
      >
        {tuner.status === 'error' && tuner.error !== null ? (
          <div role="alert" className="tuner-dock__error">
            <p className="m-0 font-display text-base font-bold text-danger">
              {t('tuner.error.title')}
            </p>
            <p className="m-0 text-sm">{t(ERROR_KEYS[tuner.error])}</p>
            <Button fullWidth onClick={turnOn}>
              {t('ui.retry')}
            </Button>
          </div>
        ) : !listening ? (
          <div className="tuner-dock__idle">
            <p className="m-0 text-sm">
              {tuner.status === 'starting' ? t('tuner.starting') : t('tuner.idle')}{' '}
              <span className="text-muted">{t('tuner.tone.hint')}</span>
            </p>
            <p className="m-0 text-xs text-muted">{t('tuner.privacy')}</p>
            <Button fullWidth loading={tuner.status === 'starting'} onClick={turnOn}>
              {t('tuner.start')}
            </Button>
          </div>
        ) : (
          <div className="tuner-dock__live">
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
                  <div className="tuner-readout__info">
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
                    <p className="tuner-numbers m-0 text-sm text-muted">
                      <span className="font-bold text-text">
                        {tuner.targetString
                          ? tp('tuner.stringLabel', {
                              n: tuner.targetString.number,
                              name: stringNameOf(instrument, tuner.targetString.number),
                            })
                          : ''}
                      </span>
                      {' · '}
                      {tp('tuner.hz', { hz: tuner.frequency.toFixed(1).replace('.', ',') })}
                      {' · '}
                      {tp('tuner.centsReadout', { cents: formatCents(tuner.cents) })}
                    </p>
                  </div>
                </>
              ) : (
                <p className="tuner-rest">
                  {tuner.settling ? t('tuner.settling') : t('tuner.rest')}
                </p>
              )}
            </div>

            <CentsMeter cents={hasReading ? tuner.cents : null} inTune={direction === 'inTune'} />

            <Button variant="secondary" fullWidth onClick={() => void tuner.stop()}>
              {t('tuner.stop')}
            </Button>
          </div>
        )}
      </div>

      <TunerAdvanced tuner={tuner} />

      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveText}
      </div>
    </section>
  );
}
