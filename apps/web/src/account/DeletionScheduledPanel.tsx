import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { formatDateTime } from '../format/dateTime';
import { t, tp, type MessageKey } from '../i18n';
import { cancelAccountDeletion, type DeletionProof } from './deletionActions';
import { deletionErrorKey } from './deletionErrors';
import { ReauthFields } from './ReauthFields';
import { TextField } from './TextField';

interface DeletionScheduledPanelProps {
  /** Vazio quando o aparelho não sabe o e-mail (ex.: 403 vindo do Google): o campo aparece. */
  email: string;
  scheduledFor: string;
}

/** "Exclusão agendada para ...": data no fuso de Rio Branco e cancelamento com reautenticação. */
export function DeletionScheduledPanel({ email, scheduledFor }: DeletionScheduledPanelProps) {
  const [emailInput, setEmailInput] = useState(email);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MessageKey | null>(null);
  const [cancelled, setCancelled] = useState(false);

  const send = async (proof: DeletionProof) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await cancelAccountDeletion(emailInput.trim(), proof);
      setPassword('');
      setCancelled(true);
    } catch (err) {
      setError(deletionErrorKey(err, true));
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (password === '' || emailInput.trim() === '') {
      setError('deletion.error.needProof');
      return;
    }
    void send({ password });
  };

  if (cancelled) {
    return (
      <section aria-labelledby="deletion-scheduled-title" className="flex flex-col gap-3 py-4">
        <h1 id="deletion-scheduled-title" className="font-display text-2xl font-extrabold">
          {t('deletion.scheduled.title')}
        </h1>
        <p role="status" className="m-0 font-bold">
          <span aria-hidden="true">✓ </span>
          {t('deletion.scheduled.cancelled')}
        </p>
        <Link to="/entrar" className="btn" data-variant="primary" data-full="true">
          {t('deletion.scheduled.signIn')}
        </Link>
      </section>
    );
  }

  return (
    <section aria-labelledby="deletion-scheduled-title" className="flex flex-col gap-3 py-4">
      <h1 id="deletion-scheduled-title" className="font-display text-2xl font-extrabold">
        {t('deletion.scheduled.title')}
      </h1>
      <p className="m-0">{tp('deletion.scheduled.body', { date: formatDateTime(scheduledFor) })}</p>
      <p className="m-0 text-muted">{t('deletion.scheduled.cancelHint')}</p>
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        {email === '' && (
          <TextField
            label={t('deletion.scheduled.email')}
            type="email"
            autoComplete="email"
            value={emailInput}
            onChange={(e) => setEmailInput(e.target.value)}
          />
        )}
        <ReauthFields
          password={password}
          onPassword={setPassword}
          onCredential={(credential) => void send({ credential })}
          disabled={busy}
        />
        {error !== null && (
          <p role="alert" className="field__error">
            <span aria-hidden="true">! </span>
            {t(error)}
          </p>
        )}
        <Button type="submit" fullWidth loading={busy}>
          {t('deletion.scheduled.cancel')}
        </Button>
      </form>
      <Link to="/" className="py-3 text-muted">
        {t('deletion.scheduled.home')}
      </Link>
    </section>
  );
}
