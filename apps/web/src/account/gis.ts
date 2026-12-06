/** Google Identity Services (ID token). Só os trechos da API usados aqui. */
export const GIS_SRC = 'https://accounts.google.com/gsi/client';

export interface GisCredentialResponse {
  credential?: string;
}

export interface GisButtonOptions {
  type: 'standard';
  theme: 'outline';
  size: 'large';
  text: 'continue_with';
  shape: 'rectangular' | 'pill';
  logo_alignment: 'left';
  width: number;
  locale: string;
}

export interface GisApi {
  accounts: {
    id: {
      initialize(config: {
        client_id: string;
        callback: (response: GisCredentialResponse) => void;
        ux_mode: 'popup';
        auto_select: false;
      }): void;
      renderButton(parent: HTMLElement, options: GisButtonOptions): void;
      cancel(): void;
    };
  };
}

declare global {
  interface Window {
    google?: GisApi;
  }
}

let pending: Promise<GisApi> | null = null;

/**
 * Carrega o script do Google sob demanda (só as telas de conta chamam isto; nunca entra no bundle).
 * Falha (offline, bloqueador de anúncios, CSP) rejeita e permite nova tentativa.
 */
export function loadGis(): Promise<GisApi> {
  if (window.google?.accounts?.id) return Promise.resolve(window.google);
  if (pending !== null) return pending;
  pending = new Promise<GisApi>((resolve, reject) => {
    const script = document.createElement('script');
    const fail = () => {
      script.remove();
      pending = null;
      reject(new Error('gis-unavailable'));
    };
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      const api = window.google;
      if (api?.accounts?.id) {
        pending = null;
        resolve(api);
      } else fail();
    };
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return pending;
}
