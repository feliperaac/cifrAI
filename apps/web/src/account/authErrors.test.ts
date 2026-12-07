import { describe, expect, it } from 'vitest';
import { messages } from '../i18n/pt-BR';
import { ApiError, NetworkError } from '../sync/apiClient';
import { authErrorKey } from './authErrors';

const api = (code: string) => new ApiError(400, code, 'texto do servidor');

describe('authErrorKey (ADR-0006)', () => {
  it.each([
    ['AGE_NOT_ALLOWED', 'register', 'account.error.underage'],
    ['GUARDIAN_CONSENT_REQUIRED', 'register', 'account.error.guardianRequired'],
    ['AGE_NOT_ALLOWED', 'googleComplete', 'account.error.underage'],
    ['GUARDIAN_CONSENT_REQUIRED', 'googleComplete', 'account.error.guardianRequired'],
    ['GOOGLE_TOKEN_INVALID', 'google', 'account.error.googleToken'],
    ['SIGNUP_TOKEN_INVALID', 'googleComplete', 'account.error.signupExpired'],
    ['GOOGLE_NOT_CONFIGURED', 'google', 'account.error.googleNotConfigured'],
    ['GOOGLE_UNAVAILABLE', 'google', 'account.error.googleUnavailable'],
    ['RATE_LIMITED', 'google', 'account.error.rate'],
    ['EMAIL_TAKEN', 'google', 'account.error.googleEmailTaken'],
    ['EMAIL_TAKEN', 'googleComplete', 'account.error.googleEmailTaken'],
    ['EMAIL_TAKEN', 'register', 'account.error.registerFailed'],
    ['ACCOUNT_DISABLED', 'login', 'account.error.disabled'],
    ['ACCOUNT_PENDING_DELETION', 'login', 'account.error.pendingDeletion'],
    ['ACCOUNT_DISABLED', 'google', 'account.error.disabled'],
    ['VALIDATION_ERROR', 'googleComplete', 'account.error.validation'],
  ] as const)('%s em %s', (code, flow, key) => {
    expect(authErrorKey(api(code), flow)).toBe(key);
    expect(messages[key]).toBeTruthy();
  });

  it('rede e erro desconhecido', () => {
    expect(authErrorKey(new NetworkError(), 'google')).toBe('account.error.offline');
    expect(authErrorKey(new Error('x'), 'google')).toBe('account.error.generic');
  });
});
