import { ApiError, NetworkError } from '../sync/apiClient';
import type { MessageKey } from '../i18n';

/**
 * Chave de catálogo para o erro de login/cadastro. Nunca repassa `message` do servidor (conteúdo remoto não
 * vira texto de UI) e, no login, não distingue e-mail inexistente de senha errada (ADR-0004, item 6).
 */
export function authErrorKey(err: unknown, flow: 'login' | 'register'): MessageKey {
  if (err instanceof NetworkError) return 'account.error.offline';
  if (!(err instanceof ApiError)) return 'account.error.generic';
  switch (err.code) {
    case 'INVALID_CREDENTIALS':
      return 'account.error.credentials';
    case 'EMAIL_TAKEN':
      return 'account.error.registerFailed';
    case 'WEAK_PASSWORD':
      return 'account.error.weak';
    case 'RATE_LIMITED':
      return 'account.error.rate';
    case 'VALIDATION_ERROR':
      return flow === 'login' ? 'account.error.credentials' : 'account.error.validation';
    default:
      return 'account.error.generic';
  }
}
