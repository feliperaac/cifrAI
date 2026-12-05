import { createStore, type StoreApi } from 'zustand/vanilla';
import type { ProgressStorage } from './types';

/**
 * Estado de sessão visto pelo motor de sync. O cookie é HttpOnly (o JS não o lê), então quem sabe
 * se há conta é a F1-24: ela chama `signIn` após login/cadastro e `signOut` no logout. Aqui só se
 * persiste essa "dica" para o app abrir já em modo conta; o servidor responde 401 se a sessão morreu.
 */
export type SessionMode = 'guest' | 'account' | 'expired';

export interface SessionData {
  mode: SessionMode;
  /** Id do usuário da conta cujo outbox está neste aparelho. */
  userId: string | null;
}

export type SignInResult =
  | { ok: true }
  /** O outbox pertence a OUTRA conta e ainda tem eventos: não envie ao usuário errado. */
  | { ok: false; reason: 'other-account-pending'; pending: number };

export interface SessionState extends SessionData {
  loaded: boolean;
  load(): Promise<void>;
  signIn(userId: string): Promise<SignInResult>;
  /** 401 do servidor: para o sync, mantém o outbox. `signIn` do mesmo usuário reativa. */
  markExpired(): Promise<void>;
  /** Volta a convidado (usado por `clearAccountData`; não apaga dados por si). */
  reset(): Promise<void>;
}

export type SessionStore = StoreApi<SessionState>;

function parseSession(value: unknown): SessionData | null {
  if (typeof value !== 'object' || value === null) return null;
  const { mode, userId } = value as { mode?: unknown; userId?: unknown };
  if (mode !== 'guest' && mode !== 'account' && mode !== 'expired') return null;
  if (userId !== null && typeof userId !== 'string') return null;
  return { mode, userId };
}

export function createSessionStore(storage: ProgressStorage): SessionStore {
  const persist = (data: SessionData) => storage.writeMeta('session', data);

  return createStore<SessionState>()((set, get) => ({
    mode: 'guest',
    userId: null,
    loaded: false,
    async load() {
      let data: SessionData | null;
      try {
        data = parseSession(await storage.readMeta('session'));
      } catch {
        data = null;
      }
      set({ ...(data ?? { mode: 'guest', userId: null }), loaded: true });
    },
    async signIn(userId) {
      const { userId: previous } = get();
      if (previous !== null && previous !== userId) {
        const { account } = await storage.counts();
        if (account > 0) return { ok: false, reason: 'other-account-pending', pending: account };
        await storage.wipeAccount();
      }
      const next: SessionData = { mode: 'account', userId };
      await persist(next);
      set({ ...next, loaded: true });
      return { ok: true };
    },
    async markExpired() {
      const { userId } = get();
      const next: SessionData = { mode: 'expired', userId };
      set({ ...next });
      await persist(next);
    },
    async reset() {
      set({ mode: 'guest', userId: null });
      await storage.wipeAccount();
    },
  }));
}

/** Onde os eventos novos são gravados: convidado até haver conta (inclusive com sessão expirada). */
export const scopeOf = (mode: SessionMode): 'guest' | 'account' =>
  mode === 'guest' ? 'guest' : 'account';
