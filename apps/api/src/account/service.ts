import {
  DELETION_WINDOW_DAYS,
  type AuthUser,
  type DeletionCancelRequest,
  type DeletionRequest,
} from '@cifrai/shared';
import {
  UNKNOWN_ORIGIN,
  noopActivityLog,
  type ActivityLog,
  type RequestOrigin,
} from '../activity/types.js';
import { REAUTH_MAX_AGE_SECONDS, type GoogleVerifier } from '../auth/google.js';
import type { PasswordHasher } from '../auth/password.js';
import type { AuthStore, ClientKind, UserRecord } from '../auth/types.js';
import { AppError } from '../errors.js';
import type { AccountStore } from './types.js';

const REAUTH_FRESH = { maxAgeSeconds: REAUTH_MAX_AGE_SECONDS };
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AccountServiceDeps {
  auth: AuthStore;
  store: AccountStore;
  hasher: PasswordHasher;
  /** Ausente = Google desligado: prova por `credential` da 503 GOOGLE_NOT_CONFIGURED. */
  googleVerifier?: GoogleVerifier | undefined;
  activity?: ActivityLog;
  now?: () => Date;
}

export interface DeletionScheduleOutcome {
  scheduledFor: Date;
  immediate: boolean;
}

const invalidCredentials = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'Senha ou credencial incorreta.');

/**
 * Exclusao de conta pelo titular (ADR-0007, decisao 8). Este servico so AGENDA e CANCELA com o papel da API; quem apaga e o
 * executor do back-office (`AccountDeletionExecutor`), que tem o segredo do HMAC do ledger.
 */
export class AccountService {
  private readonly now: () => Date;
  private readonly activity: ActivityLog;

  constructor(private readonly deps: AccountServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.activity = deps.activity ?? noopActivityLog;
  }

  private requireGoogle(): GoogleVerifier {
    if (!this.deps.googleVerifier) {
      throw new AppError(503, 'GOOGLE_NOT_CONFIGURED', 'Login com Google indisponivel.');
    }
    return this.deps.googleVerifier;
  }

  /** Senha: mesmo custo de CPU com ou sem conta/senha (verifyDummy). Google: o `sub` do token tem de ser o da conta. */
  private async proves(
    record: UserRecord | null,
    proof: { password?: string | undefined; credential?: string | undefined },
  ): Promise<boolean> {
    if (proof.credential !== undefined) {
      const identity = await this.requireGoogle().verify(proof.credential, REAUTH_FRESH);
      return Boolean(record?.googleSub) && record?.googleSub === identity.sub;
    }
    const password = (proof.password ?? '').normalize('NFC');
    if (record?.passwordHash) return this.deps.hasher.verify(record.passwordHash, password);
    await this.deps.hasher.verifyDummy(password);
    return false;
  }

  async requestDeletion(
    user: AuthUser,
    input: DeletionRequest,
    origin: RequestOrigin = UNKNOWN_ORIGIN,
    clientKind: ClientKind | null = null,
  ): Promise<DeletionScheduleOutcome> {
    const record = await this.deps.auth.findUserByEmail(user.email);
    if (!record || record.id !== user.id || !(await this.proves(record, input))) {
      throw invalidCredentials();
    }
    const now = this.now();
    const scheduledFor = input.immediate
      ? now
      : new Date(now.getTime() + DELETION_WINDOW_DAYS * DAY_MS);
    const result = await this.deps.store.scheduleDeletion(user.id, now, scheduledFor);
    if (!result) throw new AppError(401, 'UNAUTHORIZED', 'Sessao invalida ou expirada.');
    if (!result.alreadyScheduled) {
      await this.activity.recordAuthEvent({
        type: 'deletion_requested',
        userId: user.id,
        clientKind,
        ...origin,
      });
    }
    return {
      scheduledFor: result.scheduledFor,
      immediate: result.scheduledFor.getTime() <= now.getTime(),
    };
  }

  /** Sem sessao: a conta em exclusao nao tem nenhuma (foram revogadas). A prova e a mesma do pedido. */
  async cancelDeletion(
    input: DeletionCancelRequest,
    origin: RequestOrigin = UNKNOWN_ORIGIN,
    clientKind: ClientKind | null = null,
  ): Promise<void> {
    let record: UserRecord | null;
    if (input.credential !== undefined) {
      const identity = await this.requireGoogle().verify(input.credential, REAUTH_FRESH);
      record = await this.deps.auth.findUserByGoogleSub(identity.sub);
    } else {
      record = input.email ? await this.deps.auth.findUserByEmail(input.email) : null;
    }
    if (!record || !(await this.proves(record, input))) {
      await this.activity.recordAuthEvent({
        type: 'login_failed',
        userId: record?.id ?? null,
        reason: record ? 'bad_password' : 'unknown_email',
        clientKind,
        ...origin,
      });
      throw invalidCredentials();
    }
    const result = await this.deps.store.cancelDeletion(record.id, this.now());
    if (result === 'not_pending') {
      // B5: sem oraculo de "credencial valida": mesma resposta e mesmo rastro de uma prova errada (conta o limite).
      await this.activity.recordAuthEvent({
        type: 'login_failed',
        userId: record.id,
        reason: 'bad_password',
        clientKind,
        ...origin,
      });
      throw invalidCredentials();
    }
    if (result === 'not_cancellable') {
      throw new AppError(
        409,
        'DELETION_NOT_CANCELLABLE',
        'A exclusao nao pode mais ser cancelada por aqui.',
      );
    }
    await this.activity.recordAuthEvent({
      type: 'deletion_cancelled',
      userId: record.id,
      clientKind,
      ...origin,
    });
  }
}
