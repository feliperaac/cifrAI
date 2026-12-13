import { createHash } from 'node:crypto';
import { AppError } from '../errors.js';
import { REAUTH_MAX_AGE_SECONDS, type GoogleVerifier } from './google.js';

/**
 * Cache em memoria de ID tokens do Google ja usados (N6), pelo SHA-256 do token (nunca o token). TTL = idade maxima da
 * reautenticacao + tolerancia de relogio + folga: depois disso o `iat` ja reprova o token sozinho.
 * Limite: UMA replica (como o `AttemptLimiter`); o cache zera no restart (a janela de 5 min continua valendo). Teto de entradas:
 * ao lotar, descarta as mais antigas (um token descartado so volta a valer enquanto o `iat` ainda o aceitar).
 */
export const SINGLE_USE_TTL_MS = (REAUTH_MAX_AGE_SECONDS + 5 + 60) * 1000;
const MAX_ENTRIES = 10_000;

export class UsedTokenCache {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly ttlMs = SINGLE_USE_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  private key(credential: string): string {
    return createHash('sha256').update(credential).digest('hex');
  }

  private sweep(t: number): void {
    for (const [k, exp] of this.seen) {
      if (exp > t) break; // insercao em ordem crescente de expiracao (TTL fixo)
      this.seen.delete(k);
    }
    while (this.seen.size >= MAX_ENTRIES) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  /** Registra o token sem recusar (login). */
  mark(credential: string): void {
    const t = this.now();
    this.sweep(t);
    const k = this.key(credential);
    this.seen.delete(k);
    this.seen.set(k, t + this.ttlMs);
  }

  /** `false` se o token ja foi usado (login ou outra reautenticacao); senao registra e devolve `true`. */
  claim(credential: string): boolean {
    const t = this.now();
    this.sweep(t);
    const k = this.key(credential);
    const exp = this.seen.get(k);
    if (exp !== undefined && exp > t) return false;
    this.seen.set(k, t + this.ttlMs);
    return true;
  }
}

/**
 * Envolve o verificador: o login (sem `maxAgeSeconds`) marca o token; a reautenticacao (com `maxAgeSeconds`) exige token
 * ainda nao usado. Assim o token do login e qualquer token reaproveitado nao servem para "excluir agora" nem para cancelar:
 * 401 REAUTH_REQUIRED, que o front ja trata como "confirme de novo com o Google".
 */
export function withSingleUseReauth(inner: GoogleVerifier, cache: UsedTokenCache): GoogleVerifier {
  return {
    async verify(credential, opts) {
      const identity = await inner.verify(credential, opts);
      if (opts?.maxAgeSeconds === undefined) {
        cache.mark(credential);
        return identity;
      }
      if (!cache.claim(credential)) {
        throw new AppError(
          401,
          'REAUTH_REQUIRED',
          'Confirme novamente com o Google para continuar.',
        );
      }
      return identity;
    },
  };
}
