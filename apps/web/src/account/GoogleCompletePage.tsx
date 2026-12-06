import { DISPLAY_NAME_MAX_LENGTH } from '@cifrai/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { t, type MessageKey } from '../i18n';
import { ApiError } from '../sync/apiClient';
import { getSyncRuntime } from '../sync/runtime';
import { AgeFields } from './AgeFields';
import { ageBand, validateAge, withoutAgeErrors, type AgeErrors } from './ageGate';
import { authErrorKey } from './authErrors';
import { clearGoogleSignup, useGoogleSignup } from './googleSignupStore';
import { TextField } from './TextField';
import { useAuthCompletion } from './useAuthCompletion';

/** Segunda etapa do cadastro pelo Google (ADR-0006): nada foi gravado até aqui. */
export function GoogleCompletePage() {
  const navigate = useNavigate();
  const signup = useGoogleSignup();
  const [leaving, setLeaving] = useState(false);
  const { view, enter } = useAuthCompletion({
    onCancel: () => {
      // A conta já foi criada e a sessão encerrada: o token não serve mais.
      setLeaving(true);
      clearGoogleSignup();
      navigate('/entrar', { replace: true });
    },
  });
  const formRef = useRef<HTMLFormElement>(null);
  const [displayName, setDisplayName] = useState(signup?.profile.displayName ?? '');
  const [birthDate, setBirthDate] = useState('');
  const [consent, setConsent] = useState(false);
  const [errors, setErrors] = useState<AgeErrors>({});
  const [focusTick, setFocusTick] = useState(0);
  const [formError, setFormError] = useState<MessageKey | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (focusTick === 0) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  if (view !== null) return view;
  // Recarregou a página (ou chegou aqui direto): o token só vive em memória, recomeça pelo Google.
  if (signup === null) return leaving ? null : <Navigate to="/cadastro" replace />;

  const band = ageBand(birthDate);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const found = validateAge(birthDate, consent);
    setErrors(found);
    setFormError(null);
    if (Object.keys(found).length > 0) {
      setFocusTick((n) => n + 1);
      return;
    }
    setBusy(true);
    try {
      const trimmedName = displayName.trim();
      const result = await getSyncRuntime().api.googleComplete({
        signupToken: signup.signupToken,
        birthDate,
        ...(band === 'minor' ? { guardianConsent: true } : {}),
        ...(trimmedName === '' ? {} : { displayName: trimmedName }),
      });
      if (result.status !== 'authenticated') throw new ApiError(201, 'BAD_RESPONSE', 'inesperado');
      // `leaving` evita que limpar o token dispare o redirecionamento para /cadastro no meio da entrada.
      setLeaving(true);
      clearGoogleSignup();
      await enter(result.user);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'SIGNUP_TOKEN_INVALID') {
        setLeaving(true);
        clearGoogleSignup();
        navigate('/cadastro', { replace: true, state: { notice: 'signupExpired' } });
        return;
      }
      setFormError(authErrorKey(err, 'googleComplete'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="page-title" className="flex flex-col gap-3 py-4">
      <h1 id="page-title" className="font-display text-2xl font-extrabold">
        {t('account.googleComplete.title')}
      </h1>
      <p className="m-0 text-muted">{t('account.googleComplete.description')}</p>
      <form
        ref={formRef}
        noValidate
        onSubmit={(e) => void submit(e)}
        className="flex flex-col gap-4"
      >
        <TextField
          label={t('account.field.googleEmail')}
          type="email"
          value={signup.profile.email}
          readOnly
          autoComplete="email"
        />
        <TextField
          label={t('account.field.displayName')}
          value={displayName}
          onChange={(e) => setDisplayName(e.target.value)}
          autoComplete="nickname"
          maxLength={DISPLAY_NAME_MAX_LENGTH}
        />
        <AgeFields
          birthDate={birthDate}
          onBirthDate={(value) => {
            setBirthDate(value);
            setErrors({});
          }}
          consent={consent}
          onConsent={(value) => {
            setConsent(value);
            setErrors((prev) => withoutAgeErrors(prev, ['guardian']));
          }}
          errors={errors}
        />
        {formError !== null && (
          <p role="alert" className="field__error">
            <span aria-hidden="true">! </span>
            {t(formError)}
          </p>
        )}
        <Button type="submit" fullWidth loading={busy} disabled={band === 'under'}>
          {t('account.googleComplete.submit')}
        </Button>
      </form>
      <Button
        variant="secondary"
        fullWidth
        onClick={() => {
          setLeaving(true);
          clearGoogleSignup();
          navigate('/cadastro', { replace: true });
        }}
      >
        {t('account.googleComplete.cancel')}
      </Button>
    </section>
  );
}
