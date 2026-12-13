import { useState, type FormEvent } from 'react';
import { TextField } from '../account/TextField';
import { t } from '../i18n';
import { Button } from '../components/ui/Button';
import { AdminApiError, AdminNetworkError } from './adminApi';
import { getAdminSession, useAdminState } from './adminSession';
import { ta, type AdminMessageKey } from './messages';

type FormError = { key: AdminMessageKey; seconds?: number };

function errorOf(err: unknown): FormError {
  if (err instanceof AdminNetworkError) return { key: 'admin.error.offline' };
  if (err instanceof AdminApiError) {
    if (err.status === 429) {
      return err.retryAfterSec === null
        ? { key: 'admin.error.rateNoWait' }
        : { key: 'admin.error.rate', seconds: err.retryAfterSec };
    }
    if (err.code === 'ACCESS_DENIED') return { key: 'admin.error.access' };
    // Mesma mensagem para senha, e-mail e código errados (e conta bloqueada): o servidor não distingue.
    if (err.status === 401 || err.status === 400) return { key: 'admin.error.credentials' };
  }
  return { key: 'admin.error.generic' };
}

export function AdminLogin() {
  const endReason = useAdminState((s) => s.endReason);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (email.trim() === '' || password === '' || code.trim() === '') {
      setError({ key: 'admin.login.required' });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await getAdminSession().login({ email, password, code });
      setPassword('');
      setCode('');
    } catch (err) {
      setError(errorOf(err));
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  const notice =
    endReason === 'idle'
      ? ta('admin.login.idle')
      : endReason === 'expired'
        ? ta('admin.login.expired')
        : null;

  return (
    <main className="adm-login">
      <section aria-labelledby="adm-login-title" className="adm-login__card">
        <p className="adm-badge">{ta('admin.badge')}</p>
        <h1 id="adm-login-title" className="adm-title">
          {ta('admin.login.title')}
        </h1>
        <p className="m-0 text-muted">{ta('admin.login.hint')}</p>
        {notice !== null && (
          <p role="status" className="adm-note">
            {notice}
          </p>
        )}
        <form noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          <TextField
            label={ta('admin.login.email')}
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <TextField
            label={ta('admin.login.password')}
            type={show ? 'text' : 'password'}
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            action={
              <Button variant="secondary" aria-pressed={show} onClick={() => setShow((v) => !v)}>
                {t(show ? 'account.hide' : 'account.show')}
              </Button>
            }
          />
          <TextField
            label={ta('admin.login.code')}
            autoComplete="one-time-code"
            autoCapitalize="characters"
            spellCheck={false}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
          {error !== null && (
            <p role="alert" className="field__error">
              <span aria-hidden="true">! </span>
              {ta(error.key, { s: error.seconds ?? 0 })}
            </p>
          )}
          <Button type="submit" fullWidth loading={busy}>
            {ta('admin.login.submit')}
          </Button>
        </form>
      </section>
    </main>
  );
}
