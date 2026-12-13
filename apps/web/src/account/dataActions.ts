import type { ProfileUpdateRequest } from '@cifrai/shared';
import type { AuthUser } from '@cifrai/shared';
import { ApiError, NetworkError } from '../sync/apiClient';
import { getSyncRuntime } from '../sync/runtime';
import type { MessageKey } from '../i18n';
import { accountStore } from './accountStore';

/** `cifrai-meus-dados-AAAA-MM-DD.json` com a data local do aparelho. */
export function exportFileName(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `cifrai-meus-dados-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.json`;
}

/**
 * Baixa o JSON do titular e entrega como arquivo. O conteúdo só passa pela memória: não vai a cache,
 * localStorage nem IndexedDB, e o URL temporário do Blob é revogado logo após o clique.
 */
export async function downloadMyData(now: Date = new Date()): Promise<string> {
  const { api } = getSyncRuntime();
  const data = await api.exportAccount();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = exportFileName(now);
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return link.download;
}

/** Salva o perfil e atualiza o usuário no estado da conta com a resposta do servidor. */
export async function saveProfile(input: ProfileUpdateRequest): Promise<AuthUser> {
  const { api } = getSyncRuntime();
  const { user } = await api.updateProfile(input);
  accountStore.setState({ user });
  return user;
}

/** Chave de catálogo para falhas de baixar/salvar; nunca repassa `message` do servidor. */
export function dataErrorKey(err: unknown, kind: 'export' | 'profile'): MessageKey {
  if (err instanceof NetworkError) return 'data.error.offline';
  if (err instanceof ApiError) {
    if (err.status === 401) return 'data.error.unauthorized';
    if (err.status === 429 || err.code === 'RATE_LIMITED') return 'data.error.rate';
    if (kind === 'profile' && err.status === 400) return 'data.error.invalid';
  }
  return kind === 'export' ? 'data.error.exportGeneric' : 'data.error.profileGeneric';
}
