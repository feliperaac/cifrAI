import type { AdminLoginRequest } from '@cifrai/shared';
import { useStore } from 'zustand';
import { createStore, type StoreApi } from 'zustand/vanilla';
import { createAdminApi, type AdminApi } from './adminApi';

export type AdminRole = 'owner' | 'viewer';
export type EndReason = 'expired' | 'idle' | null;

export interface AdminSessionState {
  /** `loading` = ainda confirmando `GET /me` na abertura. */
  phase: 'loading' | 'anonymous' | 'ready';
  admin: { id: string; email: string; role: AdminRole } | null;
  /** Fica só em memória; recarregar a página busca outro em `/me`. */
  csrfToken: string | null;
  idleExpiresAt: number | null;
  absoluteExpiresAt: number | null;
  /** Janela de inatividade (ms) deduzida da resposta de login/me; renovada a cada chamada com sucesso. */
  idleWindowMs: number;
  stepUpUntil: number | null;
  endReason: EndReason;
}

export interface AdminSession {
  store: StoreApi<AdminSessionState>;
  api: AdminApi;
  restore(): Promise<void>;
  login(input: AdminLoginRequest): Promise<void>;
  logout(): Promise<void>;
  /** Faz o step-up e guarda o fim da janela (5 min). */
  stepUp(code: string): Promise<void>;
  clearStepUp(): void;
  /** Encerra localmente por tempo (relógio de inatividade zerou). */
  expire(reason: Exclude<EndReason, null>): void;
}

const initial: AdminSessionState = {
  phase: 'loading',
  admin: null,
  csrfToken: null,
  idleExpiresAt: null,
  absoluteExpiresAt: null,
  idleWindowMs: 15 * 60_000,
  stepUpUntil: null,
  endReason: null,
};

export function createAdminSession(
  deps: { fetchImpl?: typeof fetch; now?: () => number } = {},
): AdminSession {
  const now = deps.now ?? Date.now;
  const store = createStore<AdminSessionState>()(() => initial);

  const end = (endReason: EndReason) =>
    store.setState({ ...initial, phase: 'anonymous', endReason });

  const touch = () => {
    const s = store.getState();
    if (s.phase !== 'ready' || s.absoluteExpiresAt === null) return;
    store.setState({ idleExpiresAt: Math.min(now() + s.idleWindowMs, s.absoluteExpiresAt) });
  };

  const api = createAdminApi({
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
    getCsrf: () => store.getState().csrfToken,
    onActivity: touch,
    onUnauthorized: () => {
      if (store.getState().phase === 'ready') end('expired');
    },
  });

  const begin = (
    admin: AdminSessionState['admin'],
    csrfToken: string,
    idleExpiresAt: string,
    absoluteExpiresAt: string,
    stepUpUntil: string | null,
  ) => {
    const idle = Date.parse(idleExpiresAt);
    store.setState({
      phase: 'ready',
      admin,
      csrfToken,
      idleExpiresAt: idle,
      absoluteExpiresAt: Date.parse(absoluteExpiresAt),
      idleWindowMs: Math.max(60_000, idle - now()),
      stepUpUntil: stepUpUntil === null ? null : Date.parse(stepUpUntil),
      endReason: null,
    });
  };

  return {
    store,
    api,
    async restore() {
      try {
        const me = await api.me();
        begin(
          me.admin,
          me.csrfToken,
          me.session.idleExpiresAt,
          me.session.absoluteExpiresAt,
          me.stepUp.active ? me.stepUp.until : null,
        );
      } catch {
        // 401, sem rede ou borda recusando: tela de login (ela mostra o erro real no envio).
        store.setState({ ...initial, phase: 'anonymous' });
      }
    },
    async login(input) {
      const res = await api.login(input);
      // O login não devolve o perfil: `/me` completa (e confirma que o cookie `__Host-` foi aceito).
      store.setState({ csrfToken: res.csrfToken });
      const me = await api.me();
      begin(
        me.admin,
        me.csrfToken,
        me.session.idleExpiresAt,
        me.session.absoluteExpiresAt,
        me.stepUp.active ? me.stepUp.until : null,
      );
    },
    async logout() {
      try {
        await api.logout();
      } catch {
        // 401 (já encerrada) ou sem rede: encerra localmente; o cookie expira sozinho no servidor.
      }
      end(null);
    },
    async stepUp(code) {
      const until = await api.stepUp(code);
      store.setState({ stepUpUntil: Date.parse(until) });
    },
    clearStepUp: () => store.setState({ stepUpUntil: null }),
    expire: (reason) => end(reason),
  };
}

let current: AdminSession | null = null;
export const getAdminSession = (): AdminSession => (current ??= createAdminSession());
/** Para testes: troca a sessão singleton. */
export const setAdminSession = (session: AdminSession | null) => {
  current = session;
};

export const useAdminState = <T>(select: (s: AdminSessionState) => T): T =>
  useStore(getAdminSession().store, select);
