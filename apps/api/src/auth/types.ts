import type { SessionDelivery } from '@cifrai/shared';

export interface UserRecord {
  id: string;
  email: string;
  /** null em conta so-Google (sem senha); o login por senha nunca autentica nesse caso. */
  passwordHash: string | null;
  googleSub: string | null;
  displayName: string | null;
  /** Data de nascimento 'YYYY-MM-DD'; null se nao informada. */
  birthDate: string | null;
  /** Instante da autorizacao do responsavel (13 a 17 anos); null se nao se aplica. */
  guardianConsentAt: Date | null;
  timezone: string;
  locale: string;
  leftHanded: boolean;
  createdAt: Date;
  /** Conta desativada (admin ou exclusao agendada); null = ativa. */
  disabledAt: Date | null;
  /** Exclusao agendada (janela de arrependimento); implica `disabledAt` (CHECK do banco). */
  deletionScheduledFor: Date | null;
}

export type ClientKind = 'web' | 'native';
export const clientKindFor = (d: SessionDelivery): ClientKind => (d === 'token' ? 'native' : 'web');

export interface SessionRecord {
  id: string;
  userId: string;
  lastSeenAt: Date;
  expiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
}

export interface NewUser {
  id: string;
  email: string;
  /** null em conta so-Google. */
  passwordHash: string | null;
  displayName: string | null;
  timezone: string;
  locale: string;
  birthDate?: string | null;
  googleSub?: string | null;
  guardianConsentAt?: Date | null;
}

export interface NewSession {
  id: string;
  userId: string;
  tokenHash: Buffer;
  clientKind: ClientKind;
  createdAt: Date;
  expiresAt: Date;
  absoluteExpiresAt: Date;
}

/** Acesso a dados de autenticacao. A implementacao PostgreSQL fica em `repositories/`. */
export interface AuthStore {
  /** users + user_progress_state + sessions na mesma transacao. Lanca AppError EMAIL_TAKEN (e-mail ou google_sub ja usados). */
  createUserWithSession(user: NewUser, session: NewSession, dailyGoalXp: number): Promise<void>;
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserByGoogleSub(sub: string): Promise<UserRecord | null>;
  /** Cria a sessao e remove as mortas (expiradas/revogadas) do mesmo usuario. */
  createSession(session: NewSession, now: Date): Promise<void>;
  findSessionByTokenHash(
    tokenHash: Buffer,
  ): Promise<{ session: SessionRecord; user: UserRecord } | null>;
  touchSession(sessionId: string, lastSeenAt: Date, expiresAt: Date): Promise<void>;
  revokeSession(tokenHash: Buffer, at: Date): Promise<void>;
}
