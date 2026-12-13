import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ADMIN_STEPUP_WINDOW_SECONDS } from '@cifrai/shared';
import { AttemptLimiter } from '../auth/attempt-limiter.js';
import type { PasswordHasher } from '../auth/password.js';
import { AppError } from '../errors.js';
import { findRecoveryHash } from './recovery.js';
import { openSecret } from './seal.js';
import { verifyTotp } from './totp.js';
import type {
  AdminLookup,
  AdminRequestContext,
  AdminSessionRecord,
  AdminStore,
  FailedLoginOutcome,
} from './types.js';

export interface AdminLimits {
  /** Falhas de senha/codigo por conta (5 em 15 min, ADR-0007 secao 7). Reserva antes do verify; sucesso devolve. */
  loginFailuresPerAccount: { max: number; windowMs: number };
  /** Falhas de step-up por administrador. */
  stepUpFailuresPerAdmin: { max: number; windowMs: number };
  /** Requisicoes autenticadas por sessao. */
  apiPerSession: { max: number; windowMs: number };
}

export const DEFAULT_ADMIN_LIMITS: AdminLimits = {
  loginFailuresPerAccount: { max: 5, windowMs: 15 * 60 * 1000 },
  stepUpFailuresPerAdmin: { max: 5, windowMs: 15 * 60 * 1000 },
  apiPerSession: { max: 120, windowMs: 60 * 1000 },
};

export interface AdminPrincipal {
  adminId: string;
  sessionId: string;
  role: 'owner' | 'viewer';
  stepupAt: Date | null;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export interface IssuedAdminSession {
  token: string;
  csrfToken: string;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export interface AdminAuthServiceOptions {
  store: AdminStore;
  hasher: PasswordHasher;
  /** HMAC do token de sessao e do CSRF (ADMIN_SESSION_SECRET). */
  sessionSecret: string;
  /** AES-256-GCM do segredo TOTP (ADMIN_TOTP_KEY, 32 bytes). */
  totpKey: Buffer;
  limits?: AdminLimits;
  now?: () => number;
  log?: { error(obj: Record<string, unknown>, msg: string): void };
}

const INVALID = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'E-mail, senha ou codigo invalidos.');
const TOO_MANY = (retry: number) =>
  new AppError(429, 'RATE_LIMITED', 'Muitas tentativas. Aguarde e tente de novo.', retry);
const SESSION_MAX_CACHE = 1000;

const sha256hex = (s: string) => createHash('sha256').update(s).digest('hex');

export class AdminAuthService {
  private readonly store: AdminStore;
  private readonly hasher: PasswordHasher;
  private readonly secret: string;
  private readonly totpKey: Buffer;
  private readonly now: () => number;
  private readonly loginFailures: AttemptLimiter;
  private readonly stepUpFailures: AttemptLimiter;
  readonly sessionLimiter: AttemptLimiter;
  /**
   * sessionId -> e-mail do admin, so em memoria. O banco nao tem funcao que devolva e-mail/segredo por `admin_id` (so
   * `bo_login_lookup(email)`), e o step-up e o `/me` precisam deles. Cache perdido (reinicio) = 401 e novo login.
   * Remover quando o postgres-db entregar `bo_admin_get(admin_id)` (ver relatorio da F1-26.6).
   */
  private readonly emailBySession = new Map<string, { email: string; until: number }>();

  constructor(private readonly opts: AdminAuthServiceOptions) {
    this.store = opts.store;
    this.hasher = opts.hasher;
    this.secret = opts.sessionSecret;
    this.totpKey = opts.totpKey;
    this.now = opts.now ?? Date.now;
    const limits = opts.limits ?? DEFAULT_ADMIN_LIMITS;
    this.loginFailures = new AttemptLimiter({ ...limits.loginFailuresPerAccount, now: this.now });
    this.stepUpFailures = new AttemptLimiter({ ...limits.stepUpFailuresPerAdmin, now: this.now });
    this.sessionLimiter = new AttemptLimiter({ ...limits.apiPerSession, now: this.now });
  }

  private tokenHash = (token: string): Buffer =>
    createHmac('sha256', this.secret).update(`session:${token}`).digest();

  /** CSRF por sessao: derivado do token (sem estado), vai no cabecalho `X-CSRF-Token`. */
  csrfTokenFor = (token: string): string =>
    createHmac('sha256', this.secret).update(`csrf:${token}`).digest('base64url');

  isCsrfValid(token: string, presented: unknown): boolean {
    if (typeof presented !== 'string') return false;
    const a = Buffer.from(this.csrfTokenFor(token));
    const b = Buffer.from(presented);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async fail(
    acct: AdminLookup | null,
    outcome: FailedLoginOutcome,
    ctx: AdminRequestContext,
  ): Promise<never> {
    await this.store.recordFailedLogin(acct?.adminId ?? null, outcome, ctx);
    throw INVALID();
  }

  /** Verifica o segundo fator (TOTP de 6 digitos ou recovery code). Nunca lanca por dado ruim. */
  private async secondFactorOk(
    acct: AdminLookup,
    code: string,
    ctx: AdminRequestContext,
  ): Promise<boolean> {
    if (/^\d{6}$/.test(code)) {
      if (!acct.totpSecretEnc) return false;
      const secret = openSecret(this.totpKey, acct.totpSecretEnc, acct.adminId);
      if (!secret) {
        this.opts.log?.error({}, 'admin.totp.secret_undecryptable');
        return false;
      }
      const step = verifyTotp(secret, code, this.now());
      return step !== null && (await this.store.acceptTotpStep(acct.adminId, step));
    }
    const hash = await findRecoveryHash(this.hasher, acct.recoveryCodeHashes, code);
    return hash !== null && (await this.store.consumeRecoveryCode(acct.adminId, hash, ctx));
  }

  async login(
    input: { email: string; password: string; code: string },
    ctx: AdminRequestContext,
  ): Promise<IssuedAdminSession> {
    const slot = this.loginFailures.take(sha256hex(input.email));
    const acct = await this.store.lookup(input.email);
    if (!slot.allowed) {
      await this.store.recordFailedLogin(acct?.adminId ?? null, 'locked', ctx);
      throw TOO_MANY(slot.retryAfterSec);
    }
    // Sempre uma verificacao argon2 (real ou de fachada): tempo igual para conta existente e inexistente.
    let passwordOk = false;
    if (acct) passwordOk = await this.hasher.verify(acct.passwordHash, input.password);
    else await this.hasher.verifyDummy(input.password);
    if (!acct) return this.fail(null, 'unknown_admin', ctx);
    if (!passwordOk) return this.fail(acct, 'bad_password', ctx);
    // Conta nao ativada/desativada: a mesma recusa generica (a auditoria marca `unknown_admin` com o id).
    if (!acct.isActivated || acct.isDisabled) return this.fail(acct, 'unknown_admin', ctx);
    if (!(await this.secondFactorOk(acct, input.code, ctx)))
      return this.fail(acct, 'bad_totp', ctx);

    const token = randomBytes(32).toString('base64url');
    const sessionId = randomUUID();
    const created = await this.store.createSession(
      acct.adminId,
      sessionId,
      this.tokenHash(token),
      ctx,
    );
    if (!created.ok) throw INVALID();
    this.loginFailures.refund(sha256hex(input.email));
    this.rememberEmail(sessionId, input.email, created.absoluteExpiresAt.getTime());
    return {
      token,
      csrfToken: this.csrfTokenFor(token),
      idleExpiresAt: created.idleExpiresAt,
      absoluteExpiresAt: created.absoluteExpiresAt,
    };
  }

  private rememberEmail(sessionId: string, email: string, until: number): void {
    if (this.emailBySession.size >= SESSION_MAX_CACHE) {
      const t = this.now();
      for (const [k, v] of this.emailBySession) if (v.until <= t) this.emailBySession.delete(k);
      if (this.emailBySession.size >= SESSION_MAX_CACHE) {
        const oldest = this.emailBySession.keys().next().value;
        if (oldest !== undefined) this.emailBySession.delete(oldest);
      }
    }
    this.emailBySession.set(sessionId, { email, until });
  }

  emailOf(sessionId: string): string | null {
    const e = this.emailBySession.get(sessionId);
    if (!e) return null;
    if (e.until <= this.now()) {
      this.emailBySession.delete(sessionId);
      return null;
    }
    return e.email;
  }

  /** Valida o token (e renova a janela ociosa no banco); null = 401. */
  async authenticate(token: string): Promise<AdminPrincipal | null> {
    const s: AdminSessionRecord | null = await this.store.validateSession(this.tokenHash(token));
    return s ? { ...s } : null;
  }

  async logout(p: AdminPrincipal, ctx: AdminRequestContext): Promise<void> {
    await this.store.revokeSession(p.adminId, p.sessionId, ctx);
    this.emailBySession.delete(p.sessionId);
  }

  /** TOTP novo (nao o do login: o passo ja foi consumido) -> carimbo `stepup_at` no banco, valido por 5 min. */
  async stepUp(p: AdminPrincipal, code: string, ctx: AdminRequestContext): Promise<Date> {
    const slot = this.stepUpFailures.take(p.adminId);
    if (!slot.allowed) throw TOO_MANY(slot.retryAfterSec);
    const email = this.emailOf(p.sessionId);
    if (!email) throw new AppError(401, 'UNAUTHORIZED', 'Sessao invalida ou expirada.');
    const acct = await this.store.lookup(email);
    const secret =
      acct && acct.adminId === p.adminId && acct.totpSecretEnc
        ? openSecret(this.totpKey, acct.totpSecretEnc, acct.adminId)
        : null;
    const matched = secret ? verifyTotp(secret, code, this.now()) : null;
    // Sem passo valido: -1 faz o banco recusar e auditar `admin.stepup` denied (mesmo caminho do replay).
    const res = await this.store.stepUp(p.adminId, p.sessionId, matched ?? -1, ctx);
    if (!res.ok) {
      if (res.code === 'SESSION_INVALID')
        throw new AppError(401, 'UNAUTHORIZED', 'Sessao invalida ou expirada.');
      throw new AppError(403, 'INVALID_CODE', 'Codigo invalido ou ja utilizado.');
    }
    this.stepUpFailures.refund(p.adminId);
    return new Date(this.now() + ADMIN_STEPUP_WINDOW_SECONDS * 1000);
  }

  /** Falso se o carimbo de step-up nao existe ou passou de 5 min (o banco reconfere em toda funcao destrutiva). */
  isStepUpActive(p: AdminPrincipal): boolean {
    return (
      p.stepupAt !== null && this.now() - p.stepupAt.getTime() <= ADMIN_STEPUP_WINDOW_SECONDS * 1000
    );
  }
}
