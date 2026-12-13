import type { DeletionScheduledResponse } from '@cifrai/shared';
import { DELETION_CONFIRMATION_WORD } from '@cifrai/shared';
import { clearAccountData, getSyncRuntime, startFreshGuest } from '../sync/runtime';
import { accountStore } from './accountStore';
import { setPendingDeletion } from './deletionStore';

export type DeletionProof = { password: string } | { credential: string };

/**
 * Pede a exclusão (`POST /v1/account/deletion`). O servidor revoga todas as sessões; então o aparelho
 * apaga o progresso da conta e os dados locais (como no logout, sem chamar a API de novo) e guarda só
 * e-mail e data em memória para a tela "exclusão agendada".
 */
export async function requestAccountDeletion(
  proof: DeletionProof,
): Promise<DeletionScheduledResponse> {
  const { api } = getSyncRuntime();
  const email = accountStore.getState().user?.email ?? '';
  const result = await api.requestDeletion({
    confirmation: DELETION_CONFIRMATION_WORD,
    immediate: false,
    ...proof,
  });
  await clearAccountData({ discardPending: true });
  await startFreshGuest();
  accountStore.setState({ phase: 'ready', user: null });
  setPendingDeletion({ email, scheduledFor: result.scheduledFor });
  return result;
}

/** Cancela a exclusão (sem sessão): e-mail+senha, ou o ID token do Google. */
export async function cancelAccountDeletion(email: string, proof: DeletionProof): Promise<void> {
  const { api } = getSyncRuntime();
  await api.cancelDeletion('password' in proof ? { email, ...proof } : proof);
  setPendingDeletion(null);
}
