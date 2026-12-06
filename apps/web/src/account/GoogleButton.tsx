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

/**
 * Resultado de `GET /providers` guardado na sessão do SPA: ao ir de /entrar para /cadastro o botão já nasce no
 * lugar certo, sem refazer a consulta nem o salto de layout. Só vale para o que veio com sucesso.
 */
let knownClientId: string | null | undefined;
/** Para testes: cada caso começa sem estado herdado. */
export const resetGoogleProvidersCache = () => {
  knownClientId = undefined;
};

const MIN_WIDTH = 200;
const MAX_WIDTH = 400;
/** Debounce do redimensionamento: o botao do Google so aceita largura na hora de desenhar. */
const RESIZE_DEBOUNCE_MS = 150;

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
  const [clientId, setClientId] = useState<string | null | undefined>(knownClientId);
  const [script, setScript] = useState<ScriptState>('loading');
  const online = useOnline();
  const slot = useRef<HTMLDivElement>(null);
  const latest = useRef({ onCredential, disabled });
  useEffect(() => {
    latest.current = { onCredential, disabled };
  });

  useEffect(() => {
    if (knownClientId !== undefined) return;
    let cancelled = false;
    getSyncRuntime()
      .api.providers()
      .then(({ google }) => {
        knownClientId = google?.clientId ?? null;
        if (!cancelled) setClientId(knownClientId);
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
    let drawnWidth = 0;
    let observer: ResizeObserver | undefined;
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
        // clientWidth ja exclui a borda do contêiner: o botao ocupa toda a largura interna (de 200 a 400 px).
        const draw = () => {
          const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.floor(el.clientWidth || 320)));
          if (width === drawnWidth) return;
          drawnWidth = width;
          el.replaceChildren();
          gis.accounts.id.renderButton(el, {
            type: 'standard',
            theme: 'outline',
            size: 'large',
            text: 'continue_with',
            shape: 'pill',
            logo_alignment: 'left',
            width,
            locale: 'pt-BR',
          });
        };
        draw();
        setScript('ready');
        if (typeof ResizeObserver === 'function') {
          let timer: ReturnType<typeof setTimeout> | undefined;
          observer = new ResizeObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(draw, RESIZE_DEBOUNCE_MS);
          });
          observer.observe(el);
        }
      })
      .catch(() => {
        if (!cancelled) setScript('failed');
      });
    return () => {
      cancelled = true;
      observer?.disconnect();
      window.google?.accounts.id.cancel();
    };
  }, [clientId, online]);

  // `null` = servidor sem Google: nada aparece. Antes disso (consultando) o espaço já fica reservado.
  if (clientId === null) return null;

  return (
    <div className="google-slot">
      <div
        ref={slot}
        className="google-slot__button"
        role="group"
        aria-label={t('account.google.continue')}
        aria-busy={script === 'loading' || clientId === undefined || undefined}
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
