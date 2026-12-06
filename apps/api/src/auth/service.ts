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
import { AppError } from '../errors.js';
import type { GoogleVerifier } from './google.js';
import type { PasswordHasher } from './password.js';
import { checkPasswordPolicy } from './password.js';
import { signSignupToken, verifySignupToken } from './signup-token.js';
import { generateSessionToken, hashSessionToken } from './tokens.js';
import { clientKindFor, type AuthStore, type NewSession, type UserRecord } from './types.js';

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
  now?: () => Date;
  newId?: () => string;
  newToken?: () => string;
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

  constructor(private readonly deps: AuthServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.newToken = deps.newToken ?? generateSessionToken;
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

  async register(input: RegisterRequest): Promise<IssuedSession> {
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
      }),
      token,
      expiresAt: session.expiresAt,
      delivery: req.delivery,
    };
  }

  /** `previousToken`: sessao do cookie anterior, revogada so apos o login bem-sucedido. */
  async login(input: LoginRequest, previousToken?: string): Promise<IssuedSession> {
    const req = { ...input, password: input.password.normalize('NFC') };
    const user = await this.deps.store.findUserByEmail(req.email);
    // Mesma resposta e mesmo custo de CPU para e-mail inexistente e senha errada.
    const ok = user?.passwordHash
      ? await this.deps.hasher.verify(user.passwordHash, req.password)
      : (await this.deps.hasher.verifyDummy(req.password), false);
    if (!user || !ok) {
      throw new AppError(401, 'INVALID_CREDENTIALS', 'E-mail ou senha incorretos.');
    }
    const now = this.now();
    const { token, session } = this.buildSession(user.id, req.delivery, now);
    await this.deps.store.createSession(session, now);
    if (previousToken) await this.logout(previousToken);
    return { user: toAuthUser(user), token, expiresAt: session.expiresAt, delivery: req.delivery };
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
  async googleLogin(input: GoogleLoginRequest, previousToken?: string): Promise<GoogleLoginResult> {
    const identity = await this.requireGoogle().verify(input.credential);
    const existing = await this.deps.store.findUserByGoogleSub(identity.sub);
    if (existing) {
      const now = this.now();
      const { token, session } = this.buildSession(existing.id, input.delivery, now);
      await this.deps.store.createSession(session, now);
      if (previousToken) await this.logout(previousToken);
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
  async googleComplete(input: GoogleCompleteRequest): Promise<IssuedSession> {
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
    if (now.getTime() - session.lastSeenAt.getTime() < SESSION_TOUCH_INTERVAL_MS) {
      return { user: toAuthUser(user), expiresAt: session.expiresAt, refreshed: false };
    }
    const expiresAt = new Date(
      Math.min(now.getTime() + SESSION_IDLE_MS, session.absoluteExpiresAt.getTime()),
    );
    await this.deps.store.touchSession(session.id, now, expiresAt);
    return { user: toAuthUser(user), expiresAt, refreshed: true };
  }

  /** Idempotente: token desconhecido ou ja revogado nao e erro. */
  async logout(token: string): Promise<void> {
    await this.deps.store.revokeSession(
      hashSessionToken(token, this.deps.sessionSecret),
      this.now(),
    );
  }
}
