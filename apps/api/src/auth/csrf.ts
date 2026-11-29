import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const BEARER_RE = /^Bearer (.*)$/;
const BEARER_TOKEN_RE = /^[A-Za-z0-9_-]{20,128}$/;

/** Cookie de sessao: prefixo `__Host-` exige Secure, Path=/ e sem Domain (nao injetavel por subdominio). */
export const SESSION_COOKIE = '__Host-cifrai_sid';

/**
 * Credencial da requisicao, extraida em um unico lugar.
 *  - `bearer`: cabecalho `Authorization: Bearer ...` (qualquer outro esquema e ignorado). Tem prioridade
 *    sobre o cookie; `token` e null quando o formato e invalido (a requisicao nao autentica).
 *  - `cookie`: cookie de sessao (credencial ambiente, sujeita a CSRF).
 *  - `none`: sem credencial.
 */
export type Credential =
  { via: 'bearer'; token: string | null } | { via: 'cookie'; token: string } | { via: 'none' };

export function extractCredential(req: FastifyRequest): Credential {
  const header = req.headers.authorization;
  const m = typeof header === 'string' ? BEARER_RE.exec(header) : null;
  if (m) return { via: 'bearer', token: BEARER_TOKEN_RE.test(m[1]!) ? m[1]! : null };
  const cookie = req.cookies?.[SESSION_COOKIE];
  return cookie ? { via: 'cookie', token: cookie } : { via: 'none' };
}

export interface OriginPolicy {
  allowedOrigins: readonly string[];
}

/**
 * Defesa em profundidade alem de SameSite=Lax. Em metodo nao seguro:
 *  - credencial Bearer -> nao ha credencial ambiente, logo nao ha CSRF: libera (so o esquema `Bearer`).
 *  - Origin presente -> precisa ser a propria origem (mesmo host) ou constar em APP_ORIGINS.
 *  - Sem Origin mas com cookie de sessao -> rejeita (navegadores sempre enviam Origin em POST).
 */
export function isOriginAcceptable(
  req: FastifyRequest,
  policy: OriginPolicy,
  credential: Credential,
): boolean {
  if (SAFE_METHODS.has(req.method)) return true;
  if (credential.via === 'bearer') return true;
  const origin = req.headers.origin;
  if (typeof origin === 'string') {
    if (policy.allowedOrigins.includes(origin)) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }
  return credential.via !== 'cookie';
}

declare module 'fastify' {
  interface FastifyRequest {
    credential: Credential;
  }
}

/**
 * Aplicar no escopo que contem TODAS as rotas `/v1`: extrai a credencial para `req.credential` e rejeita
 * (403 CSRF_REJECTED) todo metodo nao seguro que falhe na checagem de origem. Rotas novas herdam.
 */
export function registerCredentials(scope: FastifyInstance, policy: OriginPolicy): void {
  scope.decorateRequest('credential', null as never);
  scope.addHook('onRequest', async (req) => {
    req.credential = extractCredential(req);
    if (!isOriginAcceptable(req, policy, req.credential)) {
      throw new AppError(403, 'CSRF_REJECTED', 'Origem da requisicao nao permitida.');
    }
  });
}
