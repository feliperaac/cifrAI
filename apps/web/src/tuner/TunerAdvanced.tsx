import { useState } from 'react';
import { A4_HZ, A4_MAX_HZ, A4_MIN_HZ } from '../audio/tuner/referencePitch';
import { Button } from '../components/ui/Button';
import { t, tp } from '../i18n';
import type { UseTuner } from './useTuner';

const A4_OPTIONS = Array.from({ length: A4_MAX_HZ - A4_MIN_HZ + 1 }, (_, i) => A4_MIN_HZ + i);

type CopyState = 'idle' | 'copied' | 'failed';

/** Copia com a API moderna; cai em execCommand (WebView/HTTP). Devolve se conseguiu. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (globalThis.navigator?.clipboard?.writeText) {
      await globalThis.navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* tenta o plano B */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

const fixed = (value: number | null, digits: number): string =>
  value === null ? t('tuner.diag.noTone') : value.toFixed(digits).replace('.', ',');

export function TunerAdvanced({ tuner }: { tuner: UseTuner }) {
  const { diagnostics } = tuner;
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const [fallbackText, setFallbackText] = useState('');
  const last = diagnostics.last;

  const copy = async () => {
    const text = diagnostics.report();
    if (await copyText(text)) {
      setCopyState('copied');
      setFallbackText('');
    } else {
      setCopyState('failed');
      setFallbackText(text);
    }
  };

  return (
    <details className="tuner-advanced">
      <summary className="tuner-advanced__summary">{t('tuner.advanced.title')}</summary>

      <div className="tuner-advanced__body">
        <div className="tuner-advanced__field">
          <label htmlFor="tuner-a4" className="font-semibold">
            {t('tuner.a4.label')}
          </label>
          <div className="tuner-advanced__row">
            <select
              id="tuner-a4"
              className="tuner-select"
              value={tuner.a4Hz}
              onChange={(event) => tuner.setA4Hz(Number(event.target.value))}
            >
              {A4_OPTIONS.map((hz) => (
                <option key={hz} value={hz}>
                  {tp('tuner.a4.option', { hz })}
                </option>
              ))}
            </select>
            {tuner.a4Hz !== A4_HZ && (
              <button
                type="button"
                className="tuner-chip tuner-chip--ghost"
                onClick={() => tuner.setA4Hz(A4_HZ)}
              >
                {t('tuner.a4.reset')}
              </button>
            )}
          </div>
          <p className="m-0 text-sm text-muted">{t('tuner.a4.hint')}</p>
        </div>

        <div className="tuner-advanced__field">
          <button
            type="button"
            role="switch"
            aria-checked={diagnostics.enabled}
            className="tuner-switch"
            onClick={() => {
              setCopyState('idle');
              setFallbackText('');
              diagnostics.setEnabled(!diagnostics.enabled);
            }}
          >
            <span className="tuner-switch__track" aria-hidden="true">
              <span className="tuner-switch__thumb" />
            </span>
            {t('tuner.diag.label')}
          </button>
          <p className="m-0 text-sm text-muted">{t('tuner.diag.hint')}</p>

          {diagnostics.enabled && (
            <div className="tuner-diag">
              <p className="tuner-diag__live m-0 text-sm" data-testid="tuner-diag-live">
                {last === null
                  ? t('tuner.diag.empty')
                  : tp('tuner.diag.live', {
                      raw: fixed(last.rawHz, 2),
                      clarity:
                        last.clarity === null ? '-' : last.clarity.toFixed(2).replace('.', ','),
                      rms: last.rms.toFixed(4).replace('.', ','),
                    })}
              </p>
              <Button
                variant="secondary"
                fullWidth
                disabled={diagnostics.count === 0}
                onClick={() => void copy()}
              >
                {t('tuner.diag.copy')}
              </Button>
              <p role="status" className="m-0 text-sm">
                {copyState === 'copied' && tp('tuner.diag.copied', { n: diagnostics.count })}
                {copyState === 'failed' && t('tuner.diag.copyFailed')}
              </p>
              {fallbackText !== '' && (
                <textarea
                  readOnly
                  className="tuner-diag__text"
                  aria-label={t('tuner.diag.textLabel')}
                  value={fallbackText}
                  rows={8}
                  onFocus={(event) => event.currentTarget.select()}
                />
              )}
            </div>
          )}
        </div>
      </div>
    </details>
  );
}
