import { useStore } from 'zustand';
import { createStore } from 'zustand/vanilla';

/**
 * Aviso "seu progresso foi reiniciado" (ADR-0007). Só memória: aparece uma vez por detecção e some ao
 * dispensar. O contrato só traz `progressEpoch` (sobe em reset E em desfazer), então o texto é neutro.
 */
export const progressNoticeStore = createStore<{ visible: boolean }>()(() => ({ visible: false }));
export const showProgressResetNotice = () => progressNoticeStore.setState({ visible: true });
export const dismissProgressResetNotice = () => progressNoticeStore.setState({ visible: false });
export const useProgressResetNotice = (): boolean =>
  useStore(progressNoticeStore, (s) => s.visible);
