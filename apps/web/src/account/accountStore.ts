import type { AuthUser } from '@cifrai/shared';
import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

export interface AccountState {
  /** `unknown` até `restoreSession` terminar; a UI não decide "convidado" antes disso. */
  phase: 'unknown' | 'ready';
  /** Só existe quando o servidor confirmou nesta abertura (offline: `null`, mas o modo da sessão manda). */
  user: AuthUser | null;
}

export const accountStore = createStore<AccountState>()(() => ({ phase: 'unknown', user: null }));

export const useAccount = (): AccountState => useStore(accountStore);
