import { randomUUID } from 'node:crypto';
import {
  ADULT_AGE,
  DEFAULT_DAILY_GOAL_XP,
  DEFAULT_USER_LOCALE,
  MIN_AGE,
  ageOn,
  type AuthUser,
  type GoogleCompleteRequest,
  type GoogleLoginRequest,
  type LoginRequest,
  type RegisterRequest,
  type SessionDelivery,
} from '@cifrai/shared';
import {
  UNKNOWN_ORIGIN,
  noopActivityLog,
  type ActivityLog,
  type AuthEventInput,
  type RequestOrigin,
} from '../activity/types.js';
import { AppError } from '../errors.js';
import type { GoogleVerifier } from './google.js';
import type { PasswordHasher } from './password.js';
import { checkPasswordPolicy } from './password.js';
import { signSignupToken, verifySignupToken } from './signup-token.js';
import { generateSessionToken, hashSessionToken } from './tokens.js';
import {
  clientKindFor,
  type AuthStore,
  type ClientKind,
  type NewSession,
  type UserRecord,
} from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Validade ociosa (deslizante) e teto absoluto da sessao. */
export const SESSION_IDLE_MS = 14 * DAY_MS;
export const SESSION_ABSOLUTE_MS = 90 * DAY_MS;
/** Renova a validade no maximo 1x por hora, para nao gravar no banco a cada requisicao. */
export const SESSION_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

export interface IssuedSession {
  user: AuthUser;
  token: string;
  expiresAt: Date;
  delivery: SessionDelivery;
}

/** Resultado do login Google: sessao emitida, ou cadastro por completar (nada gravado). */
export type GoogleLoginResult =
  | { status: 'authenticated'; issued: IssuedSession }
  | {
      status: 'signup_required';
      signupToken: string;
      profile: { email: string; displayName: string | null };
    };

export interface AuthenticatedSession {
  user: AuthUser;
  expiresAt: Date;
  /** true quando a validade foi estendida (o cookie deve ser reenviado). */
  refreshed: boolean;
}

export interface AuthServiceDeps {
  store: AuthStore;
  hasher: PasswordHasher;
  /** Ausente quando GOOGLE_CLIENT_ID nao esta configurado: rotas do Google dao 503 GOOGLE_NOT_CONFIGURED. */
  googleVerifier?: GoogleVerifier;
  sessionSecret: string;
  /** Registro de user_auth_events (ja "seguro": nunca rejeita). Ausente = nao grava (testes antigos). */
  activity?: ActivityLog;
  now?: () => Date;
  newId?: () => string;
  newToken?: () => string;
}

/**
 * 403 para conta desativada ou com exclusao agendada. Nao e 401: a identidade foi provada e o cliente nao deve
 * tratar como "sessao expirada" (limpar credencial e pedir login de novo em loop). A mensagem nao diz quem
 * desativou nem por que; quem chega aqui acertou a senha (ou o Google) ou ja tinha sessao.
 */
export function assertAccountActive(
  user: Pick<UserRecord, 'disabledAt' | 'deletionScheduledFor'>,
): void {
  if (user.deletionScheduledFor) {
    throw new AppError(
      403,
      'ACCOUNT_PENDING_DELETION',
      'Esta conta esta com a exclusao agendada. Nao e possivel entrar agora.',
      undefined,
      { scheduledFor: user.deletionScheduledFor.toISOString() },
    );
  }
  if (user.disabledAt) {
    throw new AppError(403, 'ACCOUNT_DISABLED', 'Esta conta esta desativada.');
  }
}

export const toAuthUser = (u: UserRecord): AuthUser => ({
  id: u.id,
  email: u.email,
  displayName: u.displayName,
  timezone: u.timezone,
  locale: u.locale,
  leftHanded: u.leftHanded,
  createdAt: u.createdAt.toISOString(),
});

const WEAK_MESSAGES = {
  too_common: 'Essa senha e muito comum. Escolha outra.',
  same_as_email: 'A senha nao pode ser igual ao e-mail.',
  repetitive: 'A senha e repetitiva demais. Escolha outra.',
} as const;

export class AuthService {
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly newToken: () => string;
  private readonly activity: ActivityLog;

  constructor(private readonly deps: AuthServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.newToken = deps.newToken ?? generateSessionToken;
    this.activity = deps.activity ?? noopActivityLog;
  }

  private record(
    origin: RequestOrigin,
    type: AuthEventInput['type'],
    userId: string | null,
    clientKind: ClientKind | null,
    reason?: AuthEventInput['reason'],
  ): Promise<void> {
    return this.activity.recordAuthEvent({
      type,
      userId,
      clientKind,
      ...(reason ? { reason } : {}),
      ...origin,
    });
  }

  /** Login bloqueado por limite de tentativas do e-mail (a rota decide): sem conta associada, sem e-mail. */
  recordLoginRateLimited(origin: RequestOrigin, delivery: SessionDelivery): Promise<void> {
    return this.record(origin, 'login_failed', null, clientKindFor(delivery), 'rate_limited');
  }

  private buildSession(userId: string, delivery: SessionDelivery, now: Date) {
    const token = this.newToken();
    const session: NewSession = {
      id: this.newId(),
      userId,
      tokenHash: hashSessionToken(token, this.deps.sessionSecret),
      clientKind: clientKindFor(delivery),
      createdAt: now,
      expiresAt: new Date(now.getTime() + SESSION_IDLE_MS),
      absoluteExpiresAt: new Date(now.getTime() + SESSION_ABSOLUTE_MS),
    };
    return { token, session };
  }

  /**
   * Regra de idade (ADR-0006 §5), calculada no servidor em UTC. Abaixo de MIN_AGE: nada e gravado.
   * De MIN_AGE a ADULT_AGE-1: exige a declaracao do responsavel. Devolve o instante a gravar (ou null).
   */
  private guardianConsentFor(birthDate: string, consent: boolean, now: Date): Date | null {
    const age = ageOn(birthDate, now.toISOString().slice(0, 10));
    if (age < MIN_AGE) {
      throw new AppError(403, 'AGE_NOT_ALLOWED', `O CifrAI exige ${MIN_AGE} anos ou mais.`);
    }
    if (age >= ADULT_AGE) return null;
    if (!consent) {
      throw new AppError(
        422,
        'GUARDIAN_CONSENT_REQUIRED',
        'Para menores de 18 anos e preciso a autorizacao do responsavel.',
      );
    }
    return now;
  }

  async register(
    input: RegisterRequest,
    origin: RequestOrigin = UNKNOWN_ORIGIN,
  ): Promise<IssuedSession> {
    const req = { ...input, password: input.password.normalize('NFC') };
    const problem = checkPasswordPolicy(req.password, req.email);
    if (problem) throw new AppError(400, 'WEAK_PASSWORD', WEAK_MESSAGES[problem]);
    const guardianConsentAt = this.guardianConsentFor(
      req.birthDate,
      req.guardianConsent,
      this.now(),
    );

    // O hash vem antes de qualquer consulta: o tempo nao depende de o e-mail ja existir.
    const passwordHash = await this.deps.hasher.hash(req.password);
    const now = this.now();
    const userId = this.newId();
    const { token, session } = this.buildSession(userId, req.delivery, now);
    await this.deps.store.createUserWithSession(
      {
        id: userId,
        email: req.email,
        passwordHash,
        displayName: req.displayName ?? null,
        birthDate: req.birthDate,
        guardianConsentAt,
        timezone: req.timezone,
        locale: DEFAULT_USER_LOCALE,
      },
      session,
      DEFAULT_DAILY_GOAL_XP,
    );
    await this.record(origin, 'register', userId, clientKindFor(req.delivery));
    return {
      user: toAuthUser({
        id: userId,
        email: req.email,
        passwordHash,
        googleSub: null,
        displayName: req.displayName ?? null,
        birthDate: req.birthDate,
        guardianConsentAt,
        timezone: req.timezone,
        locale: DEFAULT_USER_LOCALE,
        leftHanded: false,
        createdAt: now,
        disabledAt: null,
        deletionScheduledFor: null,
      }),
      token,
      expiresAt: session.expiresAt,
      delivery: req.delivery,
    };
  }

  /** `previousToken`: sessao do cookie anterior, revogada so apos o login bem-sucedido. */
  async login(
    input: LoginRequest,
    previousToken?: string,
    origin: RequestOrigin = UNKNOWN_ORIGIN,
  ): Promise<IssuedSession> {
    const req = { ...input, password: input.password.normalize('NFC') };
    const user = await this.deps.store.findUserByEmail(req.email);
    // Mesma resposta e mesmo custo de CPU para e-mail inexistente e senha errada.
    const ok = user?.passwordHash
      ? await this.deps.hasher.verify(user.passwordHash, req.password)
      : (await this.deps.hasher.verifyDummy(req.password), false);
    const kind = clientKindFor(req.delivery);
    if (!user || !ok) {
      // Senha errada de conta desativada cai aqui: o estado da conta so aparece depois de acertar a senha.
      await this.record(
        origin,
        'login_failed',
        user?.id ?? null,
        kind,
        user ? 'bad_password' : 'unknown_email',
      );
      throw new AppError(401, 'INVALID_CREDENTIALS', 'E-mail ou senha incorretos.');
    }
    await this.assertActiveRecording(user, origin, kind);
    const now = this.now();
    const { token, session } = this.buildSession(user.id, req.delivery, now);
    await this.deps.store.createSession(session, now);
    if (previousToken) await this.revokeToken(previousToken);
    await this.record(origin, 'login_ok', user.id, kind);
    return { user: toAuthUser(user), token, expiresAt: session.expiresAt, delivery: req.delivery };
  }

  private async assertActiveRecording(
    user: UserRecord,
    origin: RequestOrigin,
    kind: ClientKind,
  ): Promise<void> {
    try {
      assertAccountActive(user);
    } catch (err) {
      await this.record(
        origin,
        'login_failed',
        user.id,
        kind,
        user.deletionScheduledFor ? 'pending_deletion' : 'account_disabled',
      );
      throw err;
    }
  }

  private requireGoogle(): GoogleVerifier {
    const verifier = this.deps.googleVerifier;
    if (!verifier) {
      throw new AppError(503, 'GOOGLE_NOT_CONFIGURED', 'Login com Google indisponivel.');
    }
    return verifier;
  }

  /**
   * Conta existente (por `sub`) entra; `sub` novo recebe `signup_required` e NADA e gravado. Sem vinculo
   * automatico por e-mail: e-mail ja usado por outra conta e 409 (ADR-0006 §3).
   */
  async googleLogin(
    input: GoogleLoginRequest,
    previousToken?: string,
    origin: RequestOrigin = UNKNOWN_ORIGIN,
  ): Promise<GoogleLoginResult> {
    const identity = await this.requireGoogle().verify(input.credential);
    const existing = await this.deps.store.findUserByGoogleSub(identity.sub);
    if (existing) {
      const kind = clientKindFor(input.delivery);
      await this.assertActiveRecording(existing, origin, kind);
      const now = this.now();
      const { token, session } = this.buildSession(existing.id, input.delivery, now);
      await this.deps.store.createSession(session, now);
      if (previousToken) await this.revokeToken(previousToken);
      await this.record(origin, 'google_login', existing.id, kind);
      return {
        status: 'authenticated',
        issued: {
          user: toAuthUser(existing),
          token,
          expiresAt: session.expiresAt,
          delivery: input.delivery,
        },
      };
    }
    // O chamador provou controle desse e-mail no Google, entao dizer que ele ja existe nao vaza nada.
    if (await this.deps.store.findUserByEmail(identity.email)) {
      throw new AppError(409, 'EMAIL_TAKEN', 'Este e-mail ja esta cadastrado.');
    }
    return {
      status: 'signup_required',
      signupToken: signSignupToken(identity, this.deps.sessionSecret, this.now()),
      profile: { email: identity.email, displayName: identity.displayName },
    };
  }

  /** Unico ponto que cria conta Google: idade e consentimento sao checados antes de qualquer escrita. */
  async googleComplete(
    input: GoogleCompleteRequest,
    origin: RequestOrigin = UNKNOWN_ORIGIN,
  ): Promise<IssuedSession> {
    this.requireGoogle();
    const now = this.now();
    const claims = verifySignupToken(input.signupToken, this.deps.sessionSecret, now);
    if (!claims) {
      throw new AppError(
        401,
        'SIGNUP_TOKEN_INVALID',
        'Cadastro expirado. Entre com o Google de novo.',
      );
    }
    const guardianConsentAt = this.guardianConsentFor(input.birthDate, input.guardianConsent, now);
    const displayName = input.displayName ?? claims.displayName;
    const userId = this.newId();
    const { token, session } = this.buildSession(userId, input.delivery, now);
    // 23505 (sub ou e-mail ja usados, inclusive corrida entre dois `complete`) vira 409 no repositorio.
    await this.deps.store.createUserWithSession(
      {
        id: userId,
        email: claims.email,
        passwordHash: null,
        googleSub: claims.sub,
        displayName,
        birthDate: input.birthDate,
        guardianConsentAt,
        timezone: input.timezone,
        locale: DEFAULT_USER_LOCALE,
      },
      session,
      DEFAULT_DAILY_GOAL_XP,
    );
    await this.record(origin, 'google_signup', userId, clientKindFor(input.delivery));
    return {
      user: toAuthUser({
        id: userId,
        email: claims.email,
        passwordHash: null,
        googleSub: claims.sub,
        displayName,
        birthDate: input.birthDate,
        guardianConsentAt,
        timezone: input.timezone,
        locale: DEFAULT_USER_LOCALE,
        leftHanded: false,
        createdAt: now,
        disabledAt: null,
        deletionScheduledFor: null,
      }),
      token,
      expiresAt: session.expiresAt,
      delivery: input.delivery,
    };
  }

  async authenticate(token: string): Promise<AuthenticatedSession | null> {
    const tokenHash = hashSessionToken(token, this.deps.sessionSecret);
    const found = await this.deps.store.findSessionByTokenHash(tokenHash);
    if (!found) return null;
    const { session, user } = found;
    const now = this.now();
    if (
      session.revokedAt ||
      session.expiresAt.getTime() <= now.getTime() ||
      session.absoluteExpiresAt.getTime() <= now.getTime()
    ) {
      return null;
    }
    // Depois das checagens de sessao: sessao morta de conta desativada continua sendo 401 (nao revela o estado).
    assertAccountActive(user);
    if (now.getTime() - session.lastSeenAt.getTime() < SESSION_TOUCH_INTERVAL_MS) {
      return { user: toAuthUser(user), expiresAt: session.expiresAt, refreshed: false };
    }
    const expiresAt = new Date(
      Math.min(now.getTime() + SESSION_IDLE_MS, session.absoluteExpiresAt.getTime()),
    );
    await this.deps.store.touchSession(session.id, now, expiresAt);
    return { user: toAuthUser(user), expiresAt, refreshed: true };
  }

  private revokeToken(token: string): Promise<void> {
    return this.deps.store.revokeSession(
      hashSessionToken(token, this.deps.sessionSecret),
      this.now(),
    );
  }

  /** Idempotente: token desconhecido ou ja revogado nao e erro (e nao gera evento). */
  async logout(
    token: string,
    origin: RequestOrigin = UNKNOWN_ORIGIN,
    clientKind: ClientKind | null = null,
  ): Promise<void> {
    const found = await this.deps.store.findSessionByTokenHash(
      hashSessionToken(token, this.deps.sessionSecret),
    );
    const userId = found && !found.session.revokedAt ? found.session.userId : null;
    await this.revokeToken(token);
    if (userId) await this.record(origin, 'logout', userId, clientKind);
  }
}
