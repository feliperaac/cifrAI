import { EmailSchema, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@cifrai/shared';
import type { AuthUser } from '@cifrai/shared';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { t, tp, type MessageKey } from '../i18n';
import { getSyncRuntime } from '../sync/runtime';
import {
  cancelSignIn,
  completeAuth,
  discardOtherAccountAndEnter,
  type AuthOutcome,
} from './accountActions';
import { authErrorKey } from './authErrors';
import { ClaimPrompt } from './ClaimPrompt';
import { TextField } from './TextField';

type Flow = 'login' | 'register';
type Stage =
  { kind: 'form' } | { kind: 'other-pending'; user: AuthUser; pending: number } | { kind: 'claim' };

interface FieldErrors {
  email?: MessageKey;
  password?: MessageKey;
}

function validate(flow: Flow, email: string, password: string): FieldErrors {
  const errors: FieldErrors = {};
  if (!EmailSchema.safeParse(email).success) errors.email = 'account.error.email';
  const length = password.normalize('NFC').length;
  if (password === '') errors.password = 'account.error.passwordRequired';
  else if (length > PASSWORD_MAX_LENGTH) errors.password = 'account.error.passwordLong';
  else if (flow === 'register' && length < PASSWORD_MIN_LENGTH) {
    errors.password = 'account.error.passwordShort';
  }
  return errors;
}

export function AuthPage({ flow }: { flow: Flow }) {
  const navigate = useNavigate();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<Stage>({ kind: 'form' });

  const goHome = () => navigate('/', { replace: true });
  const handle = (outcome: AuthOutcome) => {
    if (outcome.kind === 'other-account-pending') return false;
    if (outcome.guestPending > 0) setStage({ kind: 'claim' });
    else goHome();
    return true;
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const errors = validate(flow, email, password);
    setFieldErrors(errors);
    setFormError(null);
    if (errors.email !== undefined || errors.password !== undefined) return;
    setBusy(true);
    try {
      const { api } = getSyncRuntime();
      const trimmedName = displayName.trim();
      const session =
        flow === 'login'
          ? await api.login({ email, password })
          : await api.register({
              email,
              password,
              ...(trimmedName === '' ? {} : { displayName: trimmedName }),
            });
      setPassword('');
      const outcome = await completeAuth(session.user);
      if (!handle(outcome) && outcome.kind === 'other-account-pending') {
        setStage({ kind: 'other-pending', user: session.user, pending: outcome.pending });
      }
    } catch (err) {
      setFormError(authErrorKey(err, flow));
    } finally {
      setBusy(false);
    }
  };

  if (stage.kind === 'claim') {
    return (
      <div className="flex flex-col gap-4 py-4">
        <ClaimPrompt onFinish={goHome} />
      </div>
    );
  }

  if (stage.kind === 'other-pending') {
    const { user, pending } = stage;
    return (
      <section aria-labelledby="page-title" className="flex flex-col gap-3 py-4">
        <h1 id="page-title" className="font-display text-2xl font-extrabold">
          {t('account.otherPending.title')}
        </h1>
        <p role="alert" className="m-0">
          {tp('account.otherPending.body', { n: pending })}
        </p>
        <Button
          fullWidth
          loading={busy}
          onClick={() => {
            setBusy(true);
            void discardOtherAccountAndEnter(user)
              .then((outcome) => {
                if (!handle(outcome)) setFormError('account.error.generic');
              })
              .catch(() => setFormError('account.error.generic'))
              .finally(() => setBusy(false));
          }}
        >
          {t('account.otherPending.discard')}
        </Button>
        <Button
          variant="secondary"
          fullWidth
          onClick={() => {
            void cancelSignIn().then(() => setStage({ kind: 'form' }));
          }}
        >
          {t('account.otherPending.cancel')}
        </Button>
        {formError !== null && (
          <p role="alert" className="field__error">
            {t(formError)}
          </p>
        )}
      </section>
    );
  }

  const isLogin = flow === 'login';
  return (
    <section aria-labelledby="page-title" className="flex flex-col gap-3 py-4">
      <h1 id="page-title" className="font-display text-2xl font-extrabold">
        {t(isLogin ? 'account.login.title' : 'account.register.title')}
      </h1>
      <p className="m-0 text-muted">
        {t(isLogin ? 'account.login.description' : 'account.register.description')}
      </p>
      <form noValidate onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
        {!isLogin && (
          <TextField
            label={t('account.field.displayName')}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            autoComplete="nickname"
            maxLength={80}
          />
        )}
        <TextField
          label={t('account.field.email')}
          type="email"
          inputMode="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={fieldErrors.email === undefined ? undefined : t(fieldErrors.email)}
        />
        <TextField
          label={t(isLogin ? 'account.field.password' : 'account.field.passwordNew')}
          type={showPassword ? 'text' : 'password'}
          autoComplete={isLogin ? 'current-password' : 'new-password'}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={fieldErrors.password === undefined ? undefined : t(fieldErrors.password)}
          action={
            <Button
              variant="secondary"
              aria-pressed={showPassword}
              onClick={() => setShowPassword((v) => !v)}
            >
              {t(showPassword ? 'account.hide' : 'account.show')}
            </Button>
          }
        />
        {formError !== null && (
          <p role="alert" className="field__error">
            <span aria-hidden="true">! </span>
            {t(formError)}
          </p>
        )}
        <Button type="submit" fullWidth loading={busy}>
          {t(isLogin ? 'account.login.submit' : 'account.register.submit')}
        </Button>
      </form>
      <Link to={isLogin ? '/cadastro' : '/entrar'} className="py-3 font-bold text-primary">
        {t(isLogin ? 'account.login.toRegister' : 'account.register.toLogin')}
      </Link>
      <Link to="/" className="py-3 text-muted">
        {t('account.skip')}
      </Link>
    </section>
  );
}
