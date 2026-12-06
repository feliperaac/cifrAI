import { useId } from 'react';
import { t } from '../i18n';
import { ageBand, todayIso, type AgeErrors } from './ageGate';
import { TextField } from './TextField';

interface AgeFieldsProps {
  birthDate: string;
  onBirthDate: (value: string) => void;
  consent: boolean;
  onConsent: (value: boolean) => void;
  errors: AgeErrors;
}

/** Data de nascimento + autorização do responsável (13 a 17). Menor de 13 vê o aviso na hora. */
export function AgeFields({ birthDate, onBirthDate, consent, onConsent, errors }: AgeFieldsProps) {
  const band = ageBand(birthDate);
  const consentId = useId();
  const consentErrorId = `${consentId}-error`;
  const hintId = `${consentId}-hint`;
  const birthError = errors.birthDate ?? (band === 'under' ? 'account.error.underage' : undefined);
  return (
    <>
      <TextField
        label={t('account.field.birthDate')}
        hint={t('account.field.birthDateHint')}
        type="date"
        autoComplete="bday"
        value={birthDate}
        min="1900-01-01"
        max={todayIso()}
        onChange={(e) => onBirthDate(e.target.value)}
        error={birthError === undefined ? undefined : t(birthError)}
      />
      {band === 'minor' && (
        <div className="field">
          <label className="check" htmlFor={consentId}>
            <input
              id={consentId}
              type="checkbox"
              className="check__input"
              checked={consent}
              onChange={(e) => onConsent(e.target.checked)}
              aria-invalid={errors.guardian !== undefined || undefined}
              aria-describedby={`${hintId}${errors.guardian === undefined ? '' : ` ${consentErrorId}`}`}
            />
            <span>{t('account.field.guardian')}</span>
          </label>
          <p id={hintId} className="field__hint">
            {t('account.field.guardianHint')}
          </p>
          {errors.guardian !== undefined && (
            <p id={consentErrorId} className="field__error">
              <span aria-hidden="true">! </span>
              {t(errors.guardian)}
            </p>
          )}
        </div>
      )}
    </>
  );
}
