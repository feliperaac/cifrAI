import type { AppendMeta, AppendStatus, StoredRecord } from '../progress/eventStore';

/** Convidado: nunca vai ao servidor. Conta: outbox enviado por `POST /v1/sync` (ADR-0002). */
export type Scope = 'guest' | 'account';

export interface Identity {
  /** Aleatório por instalação, não é identificador de hardware (ADR-0002). */
  deviceId: string;
  /** Agrupa os eventos do convidado; não é credencial. */
  guestId: string;
}

/** Evento já aceito pelo servidor. `record` fica até um snapshot do servidor cobri-lo (reconciliação). */
export interface AckedEntry {
  eventId: string;
  ackSeq: number;
  record: StoredRecord | null;
}

/** Rejeição definitiva: guardada com o motivo, nunca descartada em silêncio. */
export interface QuarantinedEvent {
  eventId: string;
  scope: Scope;
  code: string;
  at: string;
  record: StoredRecord;
}

export interface Resolution {
  /** `accepted` e `duplicate` do servidor. */
  accepted: readonly string[];
  rejected: readonly { eventId: string; code: string }[];
}

export interface StorageCounts {
  guest: number;
  account: number;
  quarantined: number;
}

export type MetaKey = 'session' | 'snapshot';

/** Codigo de rejeicao do servidor para evento de epoca antiga ou anterior a um reset de progresso (ADR-0007). */
export const PROGRESS_RESET_CODE = 'PROGRESS_RESET';

/** Quantos ids já confirmados ficam para a idempotência local (o mesmo `eventId` não grava duas vezes). */
export const ACK_RETENTION = 500;

/**
 * Armazenamento do progresso local atrás de uma interface (IndexedDB ou memória).
 * Todas as mutações são atômicas por chamada. `append` aloca o `clientSeq` (um contador por aparelho,
 * compartilhado entre convidado e conta) junto com a gravação.
 */
export interface RawProgressStorage {
  readonly kind: 'indexeddb' | 'memory';
  identity(): Promise<Identity>;
  append(
    scope: Scope,
    eventId: string,
    build: (meta: AppendMeta) => StoredRecord,
  ): Promise<AppendStatus>;
  /** Outbox do escopo, em ordem de `clientSeq`. */
  list(scope: Scope): Promise<StoredRecord[]>;
  /** Confirmados pelo servidor que o último snapshot ainda não cobre (entram por cima dele). */
  listUnreflected(): Promise<StoredRecord[]>;
  /** Tira do outbox: aceitos viram "confirmados"; rejeitados vão para a quarentena. Idempotente. */
  resolve(scope: Scope, resolution: Resolution, at: string): Promise<void>;
  listQuarantine(): Promise<QuarantinedEvent[]>;
  counts(): Promise<StorageCounts>;
  currentAckSeq(): Promise<number>;
  readMeta(key: MetaKey): Promise<unknown>;
  writeMeta(key: MetaKey, value: unknown): Promise<void>;
  /** Grava o estado do servidor e libera os confirmados com `ackSeq <= coversAckSeq`. */
  applySnapshot(snapshot: unknown, coversAckSeq: number): Promise<void>;
  /**
   * Servidor confirmou `PROGRESS_RESET` (ADR-0007): apaga cache (snapshot), confirmados e a quarentena de conta com
   * esse codigo. NAO apaga o outbox (o que foi escrito depois ainda vai ser enviado) nem a sessao.
   */
  resetAccountProgress(): Promise<void>;
  /** Logout: apaga outbox/cache/quarentena/sessão da conta. O outbox do convidado fica. */
  wipeAccount(): Promise<void>;
  /** "Descartar" no prompt de claim: apaga só o outbox do convidado (a identidade do aparelho fica). */
  discardGuest(): Promise<void>;
  /** Apaga tudo (inclusive `deviceId`/`guestId`/`clientSeq`); o próximo uso gera identidade nova. */
  wipeAll(): Promise<void>;
}

export interface ProgressStorage extends Omit<RawProgressStorage, 'kind'> {
  readonly kind: RawProgressStorage['kind'];
  /** Dispara a cada mudança (inclusive vinda de outra aba, quando há BroadcastChannel). */
  subscribe(listener: () => void): () => void;
}
