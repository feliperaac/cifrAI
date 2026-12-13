import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

/** Exclusão agendada conhecida nesta aba. Só memória: e-mail e data não vão para storage. */
export interface PendingDeletion {
  email: string;
  scheduledFor: string;
}

interface DeletionState {
  pending: PendingDeletion | null;
}

export const deletionStore = createStore<DeletionState>()(() => ({ pending: null }));
export const usePendingDeletion = (): PendingDeletion | null =>
  useStore(deletionStore, (s) => s.pending);
export const setPendingDeletion = (pending: PendingDeletion | null) =>
  deletionStore.setState({ pending });
