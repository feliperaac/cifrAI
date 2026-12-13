export interface AdminRequestContext {
  requestId: string;
  ip: string | null;
  userAgent: string | null;
}

export interface AdminLookup {
  adminId: string;
  passwordHash: string;
  role: 'owner' | 'viewer';
  totpSecretEnc: Buffer | null;
  recoveryCodeHashes: string[];
  isActivated: boolean;
  isDisabled: boolean;
}

export interface AdminSessionRecord {
  sessionId: string;
  adminId: string;
  role: 'owner' | 'viewer';
  stepupAt: Date | null;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export type FailedLoginOutcome = 'bad_password' | 'bad_totp' | 'locked' | 'unknown_admin';

/** Recusa esperada de uma funcao `bo_*`: `{ok:false, code}`. A transacao sofre COMMIT para a auditoria `denied` persistir. */
export type BoResult<T = object> = ({ ok: true } & T) | { ok: false; code: string };

/**
 * Acesso ao back-office. Toda escrita e por funcao `SECURITY DEFINER` do `cifrai_backoffice` (V016): a acao e a auditoria
 * ficam na mesma transacao. O banco nao verifica senha nem TOTP; isso e do servico.
 */
export interface AdminStore {
  lookup(email: string): Promise<AdminLookup | null>;
  recordFailedLogin(
    adminId: string | null,
    outcome: FailedLoginOutcome,
    ctx: AdminRequestContext,
  ): Promise<void>;
  /** Anti-replay atomico: false = passo ja usado, antigo ou implausivel. */
  acceptTotpStep(adminId: string, step: number): Promise<boolean>;
  consumeRecoveryCode(adminId: string, hash: string, ctx: AdminRequestContext): Promise<boolean>;
  createSession(
    adminId: string,
    sessionId: string,
    tokenHash: Buffer,
    ctx: AdminRequestContext,
  ): Promise<BoResult<{ idleExpiresAt: Date; absoluteExpiresAt: Date }>>;
  /** Renova a janela ociosa; null = invalida, expirada (15 min ociosa / 8 h absoluta), revogada ou conta inativa. */
  validateSession(tokenHash: Buffer): Promise<AdminSessionRecord | null>;
  revokeSession(adminId: string, sessionId: string, ctx: AdminRequestContext): Promise<boolean>;
  stepUp(
    adminId: string,
    sessionId: string,
    totpStep: number,
    ctx: AdminRequestContext,
  ): Promise<BoResult>;
  /** Cria a conta INATIVA (CLI). `AdminEmailTakenError` se o e-mail ja existe. */
  createAccount(email: string, passwordHash: string, requestId: string): Promise<string>;
  activateAccount(
    adminId: string,
    totpSecretEnc: Buffer,
    recoveryCodeHashes: string[],
    requestId: string,
  ): Promise<boolean>;
  /** Conferencia de papel/privilegio na partida: deve ser `cifrai_backoffice`. */
  currentUser(): Promise<string>;
}

export class AdminEmailTakenError extends Error {
  constructor() {
    super('admin email already exists');
    this.name = 'AdminEmailTakenError';
  }
}
