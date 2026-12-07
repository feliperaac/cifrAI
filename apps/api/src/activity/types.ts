import type { ClientKind } from '../auth/types.js';

/**
 * Eventos de autenticacao gravaveis pela API publica (subconjunto de `ck_user_auth_events_type`; os de admin e de
 * exclusao sao gravados pelas funcoes bo_*). Nunca carregam senha, token nem e-mail.
 */
export type AuthEventType =
  'register' | 'login_ok' | 'login_failed' | 'google_login' | 'google_signup' | 'logout';

/** Motivos de `login_failed` (`ck_user_auth_events_reason`). Conta em exclusao tambem vira `account_disabled`. */
export type AuthEventReason =
  'bad_password' | 'unknown_email' | 'rate_limited' | 'account_disabled';

/** Origem da requisicao ja saneada: IP valido ou null, UA sem controle e com no maximo 200 caracteres. */
export interface RequestOrigin {
  ip: string | null;
  userAgent: string | null;
}

export const UNKNOWN_ORIGIN: RequestOrigin = { ip: null, userAgent: null };

export interface AuthEventInput extends RequestOrigin {
  type: AuthEventType;
  /** null quando nao ha conta (e-mail desconhecido, limite por e-mail): o e-mail nunca e gravado. */
  userId: string | null;
  reason?: AuthEventReason;
  clientKind: ClientKind | null;
}

export interface SyncBatchInput extends RequestOrigin {
  userId: string;
  deviceId: string;
  accepted: number;
  duplicate: number;
  rejected: number;
  /** Contagem por codigo de REJEICAO (nunca payload, ids de evento nem datas do aluno). */
  rejectCodes: Record<string, number>;
}

/**
 * Registro de atividade (user_auth_events e sync_batches). Quem consome usa a versao "segura", que nunca rejeita:
 * falha de gravacao nao pode derrubar login nem sync.
 */
export interface ActivityLog {
  recordAuthEvent(event: AuthEventInput): Promise<void>;
  recordSyncBatch(batch: SyncBatchInput): Promise<void>;
}

export const noopActivityLog: ActivityLog = {
  recordAuthEvent: async () => {},
  recordSyncBatch: async () => {},
};
