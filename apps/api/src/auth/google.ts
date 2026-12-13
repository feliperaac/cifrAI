import { DISPLAY_NAME_MAX_LENGTH, EmailSchema } from '@cifrai/shared';
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { AppError } from '../errors.js';

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'] as const;

/** So o que o produto guarda do Google (ADR-0006 §7): sub, e-mail e nome. */
export interface GoogleIdentity {
  sub: string;
  /** Normalizado (minusculas). Sempre com `email_verified = true` no Google. */
  email: string;
  displayName: string | null;
}

/** Valida um ID token. Lanca AppError 401 GOOGLE_TOKEN_INVALID ou 503 GOOGLE_UNAVAILABLE. */
export interface GoogleVerifier {
  verify(credential: string, opts?: GoogleVerifyOptions): Promise<GoogleIdentity>;
}

export interface GoogleVerifyOptions {
  /**
   * Reautenticacao (ADR-0007 §8): exige `iat` presente, nao futuro (alem da tolerancia) e com no maximo esta idade.
   * Token velho => 401 REAUTH_REQUIRED.
   */
  maxAgeSeconds?: number;
}

/** Idade maxima do ID token numa reautenticacao de exclusao de conta (ADR-0007 §8). */
export const REAUTH_MAX_AGE_SECONDS = 300;

export interface GoogleVerifierOptions {
  clientId: string;
  /** Resolve a chave publica (padrao: JWKS remoto do Google, em cache). Injetavel para testes sem rede. */
  getKey?: JWTVerifyGetKey;
  /** Timeout da busca das chaves (ms). */
  fetchTimeoutMs?: number;
  now?: () => Date;
}

const SUB_MAX_LENGTH = 255;
const CLOCK_TOLERANCE_S = 5;

const invalid = () => new AppError(401, 'GOOGLE_TOKEN_INVALID', 'Credencial do Google invalida.');
const unavailable = () =>
  new AppError(
    503,
    'GOOGLE_UNAVAILABLE',
    'Nao foi possivel validar com o Google agora. Tente novamente.',
    5,
  );

/**
 * Falha de infraestrutura (rede, timeout, resposta ruim do endpoint de chaves) e retentavel (503); todo
 * o resto (assinatura, claims, formato) e token invalido (401). Erros que nao sao da jose vem do `fetch`.
 */
function isInfrastructureFailure(err: unknown): boolean {
  if (!(err instanceof joseErrors.JOSEError)) return true;
  return (
    err instanceof joseErrors.JWKSTimeout ||
    err.code === 'ERR_JWKS_INVALID' ||
    err.code === 'ERR_JOSE_GENERIC'
  );
}

const cleanName = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return name === '' ? null : [...name].slice(0, DISPLAY_NAME_MAX_LENGTH).join('');
};

export function createGoogleVerifier(opts: GoogleVerifierOptions): GoogleVerifier {
  const getKey =
    opts.getKey ??
    createRemoteJWKSet(new URL(GOOGLE_JWKS_URL), {
      timeoutDuration: opts.fetchTimeoutMs ?? 5000,
      cooldownDuration: 30_000,
      cacheMaxAge: 60 * 60 * 1000,
    });
  return {
    async verify(credential, verifyOpts) {
      let payload;
      try {
        ({ payload } = await jwtVerify(credential, getKey, {
          algorithms: ['RS256'],
          issuer: [...GOOGLE_ISSUERS],
          audience: opts.clientId,
          clockTolerance: CLOCK_TOLERANCE_S,
          ...(opts.now ? { currentDate: opts.now() } : {}),
        }));
      } catch (err) {
        throw isInfrastructureFailure(err) ? unavailable() : invalid();
      }
      const { sub, email, email_verified: verified, name, iat } = payload;
      if (verifyOpts?.maxAgeSeconds !== undefined) {
        const nowS = Math.floor((opts.now ? opts.now() : new Date()).getTime() / 1000);
        if (
          typeof iat !== 'number' ||
          iat > nowS + CLOCK_TOLERANCE_S ||
          nowS - iat > verifyOpts.maxAgeSeconds + CLOCK_TOLERANCE_S
        ) {
          throw new AppError(
            401,
            'REAUTH_REQUIRED',
            'Confirme novamente com o Google para continuar.',
          );
        }
      }
      if (typeof sub !== 'string' || sub === '' || sub.length > SUB_MAX_LENGTH) throw invalid();
      // Estrito: so o booleano `true` (nao "true", nao ausente).
      if (verified !== true) throw invalid();
      const parsedEmail = EmailSchema.safeParse(email);
      if (!parsedEmail.success) throw invalid();
      return { sub, email: parsedEmail.data, displayName: cleanName(name) };
    },
  };
}
