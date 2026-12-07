import { ApiError, NetworkError } from '../sync/apiClient';
import type { MessageKey } from '../i18n';

export type AuthErrorFlow = 'login' | 'register' | 'google' | 'googleComplete';

/**
 * Chave de catálogo para o erro de login/cadastro. Nunca repassa `message` do servidor (conteúdo remoto não
 * vira texto de UI) e, no login, não distingue e-mail inexistente de senha errada (ADR-0004, item 6).
 * No fluxo do Google o e-mail já foi verificado pelo Google, então `EMAIL_TAKEN` pode orientar a entrar
 * com senha sem expor nada que o usuário não controle.
 */
export function authErrorKey(err: unknown, flow: AuthErrorFlow): MessageKey {
  if (err instanceof NetworkError) return 'account.error.offline';
  if (!(err instanceof ApiError)) return 'account.error.generic';
  const google = flow === 'google' || flow === 'googleComplete';
  switch (err.code) {
    case 'INVALID_CREDENTIALS':
      return 'account.error.credentials';
    case 'ACCOUNT_DISABLED':
      return 'account.error.disabled';
    case 'ACCOUNT_PENDING_DELETION':
      return 'account.error.pendingDeletion';
    case 'EMAIL_TAKEN':
      return google ? 'account.error.googleEmailTaken' : 'account.error.registerFailed';
    case 'WEAK_PASSWORD':
      return 'account.error.weak';
    case 'RATE_LIMITED':
      return 'account.error.rate';
    case 'AGE_NOT_ALLOWED':
      return 'account.error.underage';
    case 'GUARDIAN_CONSENT_REQUIRED':
      return 'account.error.guardianRequired';
    case 'GOOGLE_TOKEN_INVALID':
      return 'account.error.googleToken';
    case 'SIGNUP_TOKEN_INVALID':
      return 'account.error.signupExpired';
    case 'GOOGLE_NOT_CONFIGURED':
      return 'account.error.googleNotConfigured';
    case 'GOOGLE_UNAVAILABLE':
      return 'account.error.googleUnavailable';
    case 'VALIDATION_ERROR':
      return flow === 'login' ? 'account.error.credentials' : 'account.error.validation';
    default:
      return 'account.error.generic';
  }
}
