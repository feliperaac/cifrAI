import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/** Validade do `signupToken` (ADR-0006 §4). */
export const SIGNUP_TOKEN_TTL_MS = 10 * 60 * 1000;

/** Separa este HMAC dos demais usos do SESSION_SECRET (hash do token de sessao). */
const DOMAIN = 'cifrai.google-signup.v1.';

export interface SignupClaims {
  sub: string;
  email: string;
  displayName: string | null;
}

const PayloadSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  name: z.string().nullable(),
  exp: z.number().int(),
});

const mac = (payloadB64: string, secret: string) =>
  createHmac('sha256', secret).update(DOMAIN).update(payloadB64).digest();

/** `base64url(json).base64url(hmac)`: sem estado no servidor; nada e gravado ate o `complete`. */
export function signSignupToken(claims: SignupClaims, secret: string, now: Date): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: claims.sub,
      email: claims.email,
      name: claims.displayName,
      exp: now.getTime() + SIGNUP_TOKEN_TTL_MS,
    }),
  ).toString('base64url');
  return `${payload}.${mac(payload, secret).toString('base64url')}`;
}

/** null para qualquer defeito (formato, assinatura, expirado): o chamador nao distingue o motivo. */
export function verifySignupToken(token: string, secret: string, now: Date): SignupClaims | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts as [string, string];
  const given = Buffer.from(sigB64, 'base64url');
  const expected = mac(payloadB64, secret);
  // timingSafeEqual exige tamanhos iguais; o tamanho do HMAC nao e segredo.
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const parsed = PayloadSchema.safeParse(json);
  if (!parsed.success || parsed.data.exp <= now.getTime()) return null;
  return { sub: parsed.data.sub, email: parsed.data.email, displayName: parsed.data.name };
}
