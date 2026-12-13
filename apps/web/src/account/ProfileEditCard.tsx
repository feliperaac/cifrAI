import { DISPLAY_NAME_MAX_LENGTH, type ProfileUpdateRequest } from '@cifrai/shared';
import { useId, useState, type FormEvent } from 'react';
import { Button } from '../components/ui/Button';
import { t, tp, type MessageKey } from '../i18n';
import { useSyncStatus } from '../sync/useSyncStatus';
import { useAccount } from './accountStore';
import { dataErrorKey, saveProfile } from './dataActions';
import { TextField } from './TextField';

/** Fusos oferecidos (Brasil + UTC); o fuso atual do usuário entra na lista se for outro. */
const TIMEZONES = [
  'America/Rio_Branco',
  'America/Manaus',
  'America/Porto_Velho',
  'America/Boa_Vista',
  'America/Cuiaba',
  'America/Campo_Grande',
  'America/Sao_Paulo',
  'America/Bahia',
  'America/Fortaleza',
  'America/Recife',
  'America/Belem',
  'America/Noronha',
  'UTC',
] as const;

type Status =
  { kind: 'idle' } | { kind: 'saving' } | { kind: 'saved' } | { kind: 'error'; key: MessageKey };

/** Editar perfil (LGPD art. 18, III): nome, mão e fuso. Envia só o que mudou. */
export function ProfileEditCard() {
  const { mode } = useSyncStatus();
  const { user } = useAccount();
  const tzId = useId();
  const [name, setName] = useState<string | null>(null);
  const [leftHanded, setLeftHanded] = useState<boolean | null>(null);
  const [timezone, setTimezone] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | undefined>();
  const [status, setStatus] = useState<Status>({ kind: 'idle' });

  if (mode !== 'account' || user === null) return null;

  const nameValue = name ?? user.displayName ?? '';
  const leftValue = leftHanded ?? user.leftHanded;
  const tzValue = timezone ?? user.timezone;
  const zones = TIMEZONES.includes(tzValue as (typeof TIMEZONES)[number])
    ? TIMEZONES
    : [tzValue, ...TIMEZONES];

  const trimmed = nameValue.trim();
  const patch: ProfileUpdateRequest = {};
  if (trimmed !== (user.displayName ?? '')) patch.displayName = trimmed === '' ? null : trimmed;
  if (leftValue !== user.leftHanded) patch.leftHanded = leftValue;
  if (tzValue !== user.timezone) patch.timezone = tzValue;
  const dirty = Object.keys(patch).length > 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (status.kind === 'saving') return;
    if (trimmed.length > DISPLAY_NAME_MAX_LENGTH) {
      setNameError(tp('profileEdit.error.nameLong', { max: DISPLAY_NAME_MAX_LENGTH }));
      return;
    }
    setNameError(undefined);
    if (!dirty) return;
    setStatus({ kind: 'saving' });
    try {
      await saveProfile(patch);
      setName(null);
      setLeftHanded(null);
      setTimezone(null);
      setStatus({ kind: 'saved' });
    } catch (err) {
      setStatus({ kind: 'error', key: dataErrorKey(err, 'profile') });
    }
  };

  const touch = () => {
    if (status.kind !== 'saving') setStatus({ kind: 'idle' });
  };

  return (
    <section aria-labelledby="profile-edit-title" className="card flex flex-col gap-3">
      <h2 id="profile-edit-title" className="m-0 font-display text-xl font-extrabold">
        {t('profileEdit.title')}
      </h2>
      <p className="m-0 text-muted">{t('profileEdit.privacy')}</p>
      <form noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        <TextField
          label={t('profileEdit.name')}
          value={nameValue}
          onChange={(e) => {
            setName(e.target.value);
            touch();
          }}
          error={nameError}
          autoComplete="nickname"
          maxLength={DISPLAY_NAME_MAX_LENGTH + 20}
        />
        <div className="field">
          <label htmlFor={tzId} className="field__label">
            {t('profileEdit.timezone')}
          </label>
          <select
            id={tzId}
            className="field__input"
            value={tzValue}
            onChange={(e) => {
              setTimezone(e.target.value);
              touch();
            }}
          >
            {zones.map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
          <p className="field__hint">{t('profileEdit.timezoneHint')}</p>
        </div>
        <label className="flex min-h-tap cursor-pointer items-center justify-between gap-3 rounded-card border border-border bg-surface px-3 py-2 has-[:focus-visible]:outline-3">
          <span className="flex flex-col">
            <span className="font-semibold">{t('profileEdit.leftHanded')}</span>
            <span className="text-sm text-muted">{t('profileEdit.leftHandedHint')}</span>
          </span>
          <input
            type="checkbox"
            role="switch"
            checked={leftValue}
            onChange={(e) => {
              setLeftHanded(e.target.checked);
              touch();
            }}
            className="size-6 accent-[var(--color-primary,currentColor)]"
          />
        </label>
        <Button type="submit" fullWidth loading={status.kind === 'saving'} disabled={!dirty}>
          {t('profileEdit.save')}
        </Button>
        {status.kind === 'saved' && (
          <p role="status" className="m-0 font-semibold">
            <span aria-hidden="true">✓ </span>
            {t('profileEdit.saved')}
          </p>
        )}
        {status.kind === 'error' && (
          <p role="alert" className="field__error">
            <span aria-hidden="true">! </span>
            {t(status.key)}
          </p>
        )}
      </form>
    </section>
  );
}
