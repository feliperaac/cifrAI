import { useEffect, useRef, useState } from 'react';
import { t } from '../i18n';
import { getSyncRuntime } from '../sync/runtime';
import { loadGis } from './gis';

interface GoogleButtonProps {
  /** Recebe o ID token do Google. Não é guardado em estado nem em storage: sai direto para a API. */
  onCredential: (credential: string) => void;
  disabled?: boolean;
}

type ScriptState = 'loading' | 'ready' | 'failed';

const MIN_WIDTH = 200;
const MAX_WIDTH = 400;

const useOnline = (): boolean => {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);
  return online;
};

/**
 * "Continuar com o Google" (ADR-0006). Só aparece se `GET /providers` devolver `google`; o script do GIS
 * é carregado aqui, sob demanda. Falhas nunca bloqueiam e-mail e senha.
 */
export function GoogleButton({ onCredential, disabled = false }: GoogleButtonProps) {
  /** `undefined` = ainda consultando `/providers`; `null` = sem Google (botão escondido). */
  const [clientId, setClientId] = useState<string | null | undefined>(undefined);
  const [script, setScript] = useState<ScriptState>('loading');
  const online = useOnline();
  const slot = useRef<HTMLDivElement>(null);
  const latest = useRef({ onCredential, disabled });
  useEffect(() => {
    latest.current = { onCredential, disabled };
  });

  useEffect(() => {
    let cancelled = false;
    getSyncRuntime()
      .api.providers()
      .then(({ google }) => {
        if (!cancelled) setClientId(google?.clientId ?? null);
      })
      .catch(() => {
        if (!cancelled) setClientId(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (typeof clientId !== 'string' || !online) return;
    let cancelled = false;
    loadGis()
      .then((gis) => {
        const el = slot.current;
        if (cancelled || el === null) return;
        gis.accounts.id.initialize({
          client_id: clientId,
          ux_mode: 'popup',
          auto_select: false,
          callback: ({ credential }) => {
            const { onCredential: send, disabled: blocked } = latest.current;
            if (typeof credential === 'string' && credential !== '' && !blocked) send(credential);
          },
        });
        el.replaceChildren();
        const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.floor(el.clientWidth || 320)));
        gis.accounts.id.renderButton(el, {
          type: 'standard',
          theme: 'outline',
          size: 'large',
          text: 'continue_with',
          shape: 'rectangular',
          logo_alignment: 'left',
          width,
          locale: 'pt-BR',
        });
        setScript('ready');
      })
      .catch(() => {
        if (!cancelled) setScript('failed');
      });
    return () => {
      cancelled = true;
      window.google?.accounts.id.cancel();
    };
  }, [clientId, online]);

  if (typeof clientId !== 'string') return null;

  return (
    <div className="google-slot">
      <div
        ref={slot}
        className="google-slot__button"
        role="group"
        aria-label={t('account.google.continue')}
        aria-busy={script === 'loading' || undefined}
        hidden={!online || script === 'failed'}
      />
      {!online && (
        <p role="status" className="field__hint m-0">
          {t('account.google.offline')}
        </p>
      )}
      {online && script === 'failed' && (
        <p role="alert" className="field__error">
          {t('account.google.scriptFailed')}
        </p>
      )}
      <p className="google-divider">{t('account.google.orEmail')}</p>
    </div>
  );
}
