import { DELETION_CONFIRMATION_WORD, DELETION_WINDOW_DAYS } from '@cifrai/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { t, tp, type MessageKey } from '../i18n';
import { useSyncStatus } from '../sync/useSyncStatus';
import { requestAccountDeletion, type DeletionProof } from './deletionActions';
import { deletionErrorKey } from './deletionErrors';
import { ReauthFields } from './ReauthFields';
import { TextField } from './TextField';

/** "Excluir minha conta" no Perfil (só com conta conectada): reautenticação + palavra EXCLUIR. */
export function DeleteAccountCard() {
  const { mode } = useSyncStatus();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [word, setWord] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (open) titleRef.current?.focus();
  }, [open]);

  if (mode !== 'account') return null;

  const confirmed = word === DELETION_CONFIRMATION_WORD;

  const send = async (proof: DeletionProof) => {
    if (busy) return;
    if (!confirmed) {
      setError('deletion.error.word');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await requestAccountDeletion(proof);
      navigate('/conta/exclusao-agendada', { replace: true });
    } catch (err) {
      setError(deletionErrorKey(err, false));
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (password === '') {
      setError('deletion.error.needProof');
      return;
    }
    void send({ password });
  };

  if (!open) {
    return (
      <section aria-labelledby="delete-title" className="card flex flex-col gap-3">
        <h2 id="delete-title" className="m-0 font-display text-xl font-extrabold">
          {t('deletion.title')}
        </h2>
        <p className="m-0 text-muted">{tp('deletion.window', { days: DELETION_WINDOW_DAYS })}</p>
        <Button variant="secondary" fullWidth onClick={() => setOpen(true)}>
          {t('deletion.open')}
        </Button>
      </section>
    );
  }

  return (
    <section aria-labelledby="delete-title" className="card flex flex-col gap-3">
      <h2
        id="delete-title"
        ref={titleRef}
        tabIndex={-1}
        className="m-0 font-display text-xl font-extrabold"
      >
        {t('deletion.title')}
      </h2>
      <p className="m-0">{t('deletion.intro')}</p>
      <p className="m-0 text-muted">{tp('deletion.window', { days: DELETION_WINDOW_DAYS })}</p>
      <p className="m-0 text-muted">{t('deletion.local')}</p>
      <p className="m-0 font-bold">{t('deletion.reauth')}</p>
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <ReauthFields
          password={password}
          onPassword={setPassword}
          onCredential={(credential) => void send({ credential })}
          disabled={busy}
        />
        <TextField
          label={tp('deletion.confirmLabel', { word: DELETION_CONFIRMATION_WORD })}
          hint={t('deletion.confirmHint')}
          value={word}
          onChange={(e) => setWord(e.target.value)}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
        />
        {error !== null && (
          <p role="alert" className="field__error">
            <span aria-hidden="true">! </span>
            {tp(error, { word: DELETION_CONFIRMATION_WORD })}
          </p>
        )}
        <Button type="submit" fullWidth loading={busy} disabled={!confirmed}>
          {t('deletion.submit')}
        </Button>
        <Button variant="ghost" fullWidth onClick={() => setOpen(false)}>
          {t('deletion.cancelAction')}
        </Button>
      </form>
    </section>
  );
}
