import { useState } from 'react';
import { t } from '../i18n';
import { Button } from '../components/ui/Button';
import { GoogleButton } from './GoogleButton';
import { TextField } from './TextField';

interface ReauthFieldsProps {
  password: string;
  onPassword: (value: string) => void;
  /** ID token do Google: sai direto para a API, não é guardado. */
  onCredential: (credential: string) => void;
  disabled?: boolean;
  error?: string | undefined;
}

/** Prova de identidade: senha ou Google (contas só-Google não têm senha). */
export function ReauthFields({
  password,
  onPassword,
  onCredential,
  disabled = false,
  error,
}: ReauthFieldsProps) {
  const [show, setShow] = useState(false);
  return (
    <>
      <TextField
        label={t('deletion.password')}
        type={show ? 'text' : 'password'}
        autoComplete="current-password"
        value={password}
        onChange={(e) => onPassword(e.target.value)}
        error={error}
        action={
          <Button variant="secondary" aria-pressed={show} onClick={() => setShow((v) => !v)}>
            {t(show ? 'account.hide' : 'account.show')}
          </Button>
        }
      />
      <GoogleButton onCredential={onCredential} disabled={disabled} />
    </>
  );
}
