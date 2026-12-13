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

export type AdminGetResult = BoResult<{
  adminId: string;
  email: string;
  role: 'owner' | 'viewer';
  /** Segredo TOTP ainda cifrado (AES-GCM); null = conta nunca ativada. */
  totpSecretEnc: Buffer | null;
  stepupAt: Date | null;
  lastLoginAt: Date | null;
  createdAt: Date;
}>;

/** Pagina de uma leitura por cursor (chave composta `(instante, id)`, ordem decrescente). */
export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
}

export type UserStatus = 'active' | 'disabled' | 'pending_deletion';

export interface UserListFilter {
  q?: string | undefined;
  status?: UserStatus | undefined;
  provider?: 'password' | 'google' | undefined;
  createdFrom?: string | undefined;
  createdTo?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

export interface UserListRow {
  id: string;
  email: string;
  status: UserStatus;
  hasPassword: boolean;
  hasGoogle: boolean;
  createdAt: Date;
  xpTotal: number;
  streakCurrent: number;
}

export interface UserDetailRow extends UserListRow {
  lastActivityDate: string | null;
  displayName: string | null;
  ageBand: '<18' | '18+' | null;
  guardianConsentAt: Date | null;
  timezone: string;
  disabledAt: Date | null;
  deletionScheduledFor: Date | null;
  streakBest: number;
  progressEpoch: number;
}

export type UserLogScope = 'auth_events' | 'sync_batches' | 'sessions' | 'progress_resets';

export interface AuthEventRow {
  id: number;
  eventType: string;
  reason: string | null;
  occurredAt: Date;
  ip: string | null;
  userAgent: string | null;
  clientKind: string | null;
}
export interface SyncBatchRow {
  id: number;
  deviceId: string;
  accepted: number;
  duplicate: number;
  rejected: number;
  rejectCodes: Record<string, unknown>;
  receivedAt: Date;
  ip: string | null;
  userAgent: string | null;
  durationMs: number | null;
  progressEpoch: number | null;
}
export interface UserSessionRow {
  id: string;
  clientKind: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
}
export interface ProgressResetRow {
  id: number;
  source: string;
  resetAt: Date;
  eventCount: number;
  xpBefore: number;
  undoneAt: Date | null;
  purgedAt: Date | null;
}
export interface MetricsDayRow {
  day: string;
  signups: number;
  activeUsers: number;
  xp: number;
  lessonsCompleted: number;
}

/** Cursor invalido (adulterado ou de outra consulta): a rota responde 400. */
export class InvalidCursorError extends Error {
  constructor() {
    super('invalid cursor');
    this.name = 'InvalidCursorError';
  }
}

/** Janela de metricas recusada pelo banco (SQLSTATE CA401): a rota responde 400 INVALID_RANGE. */
export class InvalidRangeError extends Error {
  constructor() {
    super('invalid metrics range');
    this.name = 'InvalidRangeError';
  }
}

export interface AuditRow {
  chainSeq: number;
  occurredAt: string;
  adminId: string | null;
  adminEmail: string | null;
  action: string;
  targetUserId: string | null;
  result: 'ok' | 'denied' | 'error';
  reason: string | null;
  requestId: string | null;
  code: string | null;
  scope: string | null;
}

export interface AuditFilter {
  limit: number;
  /** `chain_seq` do ultimo item da pagina anterior (o cursor opaco e decodificado na rota). */
  beforeSeq?: number | undefined;
  action?: string | undefined;
  result?: 'ok' | 'denied' | 'error' | undefined;
  target?: string | undefined;
}

/**
 * Leituras do back-office: SOMENTE views `admin_v_*`. As de dado pessoal (detalhe e logs de um usuario) gravam
 * `bo_record_read` na mesma transacao, antes de devolver; `{ok:false}` = sessao invalida (auditado `denied`).
 */
export interface AdminReadStore {
  listUsers(filter: UserListFilter): Promise<CursorPage<UserListRow>>;
  /** `null` = usuario inexistente (sem auditoria). */
  userDetail(a: ReadActor, userId: string): Promise<BoResult<{ user: UserDetailRow }> | null>;
  authEvents(
    a: ReadActor,
    userId: string,
    page: { limit: number; cursor?: string | undefined },
  ): Promise<BoResult<CursorPage<AuthEventRow>> | null>;
  syncBatches(
    a: ReadActor,
    userId: string,
    page: { limit: number; cursor?: string | undefined },
  ): Promise<BoResult<CursorPage<SyncBatchRow>> | null>;
  userSessions(
    a: ReadActor,
    userId: string,
    page: { limit: number; cursor?: string | undefined },
  ): Promise<BoResult<CursorPage<UserSessionRow>> | null>;
  progressResets(
    a: ReadActor,
    userId: string,
    page: { limit: number; cursor?: string | undefined },
  ): Promise<BoResult<CursorPage<ProgressResetRow>> | null>;
  /** `bo_audit_list`: ja audita a propria leitura (nao chamar `bo_record_read`); recusa = `{ok:false}`. */
  auditList(
    a: ReadActor,
    filter: AuditFilter,
  ): Promise<BoResult<{ items: AuditRow[]; nextSeq: number | null }>>;
  /** `bo_metrics_daily`; janela invalida = `InvalidRangeError`. */
  metricsDaily(from: string, to: string): Promise<MetricsDayRow[]>;
}

/**
 * Acoes destrutivas (V016): sessao + owner + step-up <= 5 min + motivo sao conferidos NO BANCO; recusa = `{ok:false, code}`
 * (codigos: SESSION_INVALID, FORBIDDEN, STEP_UP_REQUIRED, REASON_INVALID, USER_NOT_FOUND e os de estado de cada funcao).
 */
export interface AdminActionStore {
  resetProgress(
    a: ReadActor,
    userId: string,
    reason: string,
  ): Promise<
    BoResult<{ resetId: number; eventCount: number; xpBefore: number; progressEpoch: number }>
  >;
  undoProgressReset(
    a: ReadActor,
    resetId: string,
    reason: string,
  ): Promise<
    BoResult<{
      resetId: number;
      restoredEvents: number;
      orphanEvents: number;
      progressEpoch: number;
      rebuildPending: boolean;
    }>
  >;
  disableUser(a: ReadActor, userId: string, reason: string): Promise<BoResult<{ revoked: number }>>;
  enableUser(a: ReadActor, userId: string, reason: string): Promise<BoResult>;
  revokeSessions(
    a: ReadActor,
    userId: string,
    reason: string,
  ): Promise<BoResult<{ revoked: number }>>;
  scheduleDeletion(
    a: ReadActor,
    userId: string,
    reason: string,
    immediate: boolean,
  ): Promise<BoResult<{ scheduledFor: Date; revoked: number }>>;
  cancelDeletion(a: ReadActor, userId: string, reason: string): Promise<BoResult>;
}

export interface ReadActor {
  adminId: string;
  sessionId: string;
  ctx: AdminRequestContext;
}

/**
 * Acesso ao back-office. Toda escrita e por funcao `SECURITY DEFINER` do `cifrai_backoffice` (V016): a acao e a auditoria
 * ficam na mesma transacao. O banco nao verifica senha nem TOTP; isso e do servico.
 */
export interface AdminStore extends AdminReadStore, AdminActionStore {
  /** Admin da sessao (e-mail, papel, segredo TOTP cifrado, step-up) por `bo_admin_get`; recusa = `{ok:false}`. */
  getAdmin(adminId: string, sessionId: string, ctx: AdminRequestContext): Promise<AdminGetResult>;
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
