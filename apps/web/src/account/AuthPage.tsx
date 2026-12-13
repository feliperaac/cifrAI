import { EmailSchema, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@cifrai/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { t, type MessageKey } from '../i18n';
import { getSyncRuntime } from '../sync/runtime';
import { AgeFields } from './AgeFields';
import { ageBand, validateAge, withoutAgeErrors, type AgeErrors } from './ageGate';
import { authErrorKey } from './authErrors';
import { DeletionScheduledPanel } from './DeletionScheduledPanel';
import { scheduledForOf } from './deletionErrors';
import { GoogleButton } from './GoogleButton';
import { setGoogleSignup } from './googleSignupStore';
import { TextField } from './TextField';
import { useAuthCompletion } from './useAuthCompletion';

type Flow = 'login' | 'register';

interface FieldErrors extends AgeErrors {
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

/** Recado passado por navegação (ex.: o cadastro pelo Google expirou); nunca carrega dados pessoais. */
function useRouteNotice(): MessageKey | null {
  const { state } = useLocation() as { state: { notice?: unknown } | null };
  return state?.notice === 'signupExpired' ? 'account.error.signupExpired' : null;
}

export function AuthPage({ flow }: { flow: Flow }) {
  const navigate = useNavigate();
  const notice = useRouteNotice();
  const { view, enter } = useAuthCompletion();
  const formRef = useRef<HTMLFormElement>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [consent, setConsent] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [focusTick, setFocusTick] = useState(0);
  const [formError, setFormError] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [scheduled, setScheduled] = useState<{ email: string; scheduledFor: string } | null>(null);

  // Foco no primeiro campo inválido depois que os erros foram pintados.
  useEffect(() => {
    if (focusTick === 0) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const errors: FieldErrors = {
      ...validate(flow, email, password),
      ...(flow === 'register' ? validateAge(birthDate, consent) : {}),
    };
    setFieldErrors(errors);
    setFormError(null);
    if (Object.keys(errors).length > 0) {
      setFocusTick((n) => n + 1);
      return;
    }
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
              birthDate,
              ...(ageBand(birthDate) === 'minor' ? { guardianConsent: true } : {}),
              ...(trimmedName === '' ? {} : { displayName: trimmedName }),
            });
      setPassword('');
      await enter(session.user);
    } catch (err) {
      const scheduledFor = scheduledForOf(err);
      if (scheduledFor !== null) setScheduled({ email: email.trim(), scheduledFor });
      setFormError(authErrorKey(err, flow));
    } finally {
      setBusy(false);
    }
  };

  const onGoogleCredential = async (credential: string) => {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    try {
      const result = await getSyncRuntime().api.googleLogin({ credential });
      if (result.status === 'authenticated') await enter(result.user);
      else {
        setGoogleSignup({ signupToken: result.signupToken, profile: result.profile });
        navigate('/cadastro/google');
      }
    } catch (err) {
      const scheduledFor = scheduledForOf(err);
      if (scheduledFor !== null) setScheduled({ email: '', scheduledFor });
      setFormError(authErrorKey(err, 'google'));
    } finally {
      setBusy(false);
    }
  };

  if (view !== null) return view;
  if (scheduled !== null) return <DeletionScheduledPanel {...scheduled} />;

  const isLogin = flow === 'login';
  const underage = !isLogin && ageBand(birthDate) === 'under';
  return (
    <section aria-labelledby="page-title" className="flex flex-col gap-3 py-4">
      <h1 id="page-title" className="font-display text-2xl font-extrabold">
        {t(isLogin ? 'account.login.title' : 'account.register.title')}
      </h1>
      <p className="m-0 text-muted">
        {t(isLogin ? 'account.login.description' : 'account.register.description')}
      </p>
      {notice !== null && (
        <p role="alert" className="field__error">
          <span aria-hidden="true">! </span>
          {t(notice)}
        </p>
      )}
      <GoogleButton onCredential={(c) => void onGoogleCredential(c)} disabled={busy} />
      <form
        ref={formRef}
        noValidate
        onSubmit={(e) => void submit(e)}
        className="flex flex-col gap-4"
      >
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
        {!isLogin && (
          <AgeFields
            birthDate={birthDate}
            onBirthDate={(value) => {
              setBirthDate(value);
              setFieldErrors((prev) => withoutAgeErrors(prev, ['birthDate', 'guardian']));
            }}
            consent={consent}
            onConsent={(value) => {
              setConsent(value);
              setFieldErrors((prev) => withoutAgeErrors(prev, ['guardian']));
            }}
            errors={fieldErrors}
          />
        )}
        {formError !== null && (
          <p role="alert" className="field__error">
            <span aria-hidden="true">! </span>
            {t(formError)}
          </p>
        )}
        <Button type="submit" fullWidth loading={busy} disabled={underage}>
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
