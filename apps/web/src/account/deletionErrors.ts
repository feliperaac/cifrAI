import { ApiError, NetworkError } from '../sync/apiClient';
import type { MessageKey } from '../i18n';

/** Chave de catálogo para falhas de excluir/cancelar a exclusão; nunca repassa `message` do servidor. */
export function deletionErrorKey(err: unknown, cancel: boolean): MessageKey {
  if (err instanceof NetworkError) return 'deletion.error.offline';
  if (!(err instanceof ApiError)) return 'deletion.error.generic';
  switch (err.code) {
    case 'INVALID_CREDENTIALS':
      // Cancelar sem exclusão pendente também volta 401 INVALID_CREDENTIALS (anti-enumeração).
      return cancel ? 'deletion.cancel.error.credentials' : 'deletion.error.credentials';
    case 'REAUTH_REQUIRED':
      return 'deletion.error.reauth';
    case 'RATE_LIMITED':
      return 'deletion.error.rate';
    case 'GOOGLE_TOKEN_INVALID':
      return 'deletion.error.googleToken';
    case 'DELETION_NOT_CANCELLABLE':
      return cancel ? 'deletion.cancel.error.notCancellable' : 'deletion.error.generic';
    case 'DELETION_NOT_PENDING':
      return cancel ? 'deletion.cancel.error.notPending' : 'deletion.error.generic';
    default:
      return 'deletion.error.generic';
  }
}

/** `scheduledFor` do 403 `ACCOUNT_PENDING_DELETION` (ISO), ou `null` se ausente/ilegível. */
export function scheduledForOf(err: unknown): string | null {
  if (!(err instanceof ApiError) || err.code !== 'ACCOUNT_PENDING_DELETION') return null;
  const value = err.details['scheduledFor'];
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}
