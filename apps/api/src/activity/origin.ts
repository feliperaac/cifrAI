import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { RequestOrigin } from './types.js';

export const USER_AGENT_MAX = 200;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** UA sem caracteres de controle, aparado e truncado a 200 (`user_agent varchar(200)`); vazio vira null. */
export function sanitizeUserAgent(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = Array.from(raw.replace(CONTROL_CHARS, '').trim()).slice(0, USER_AGENT_MAX).join('');
  return clean === '' ? null : clean;
}

/** So um IP valido vai para a coluna `inet`; qualquer outra coisa vira null (nunca derruba a gravacao). */
export function sanitizeIp(raw: unknown): string | null {
  return typeof raw === 'string' && isIP(raw) !== 0 ? raw : null;
}

/** `req.ip` ja respeita `trustProxy`; o IP so e confiavel depois da F5-06 (M3). */
export function originOf(req: FastifyRequest): RequestOrigin {
  return { ip: sanitizeIp(req.ip), userAgent: sanitizeUserAgent(req.headers['user-agent']) };
}
