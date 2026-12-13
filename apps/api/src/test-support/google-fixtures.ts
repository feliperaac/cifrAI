import { randomBytes } from 'node:crypto';
import { SignJWT, generateKeyPair, type CryptoKey } from 'jose';
import { createGoogleVerifier, type GoogleVerifier } from '../auth/google.js';

export const TEST_CLIENT_ID = 'cifrai-test.apps.googleusercontent.com';

export interface MintOptions {
  sub?: string;
  email?: string;
  name?: string | null;
  emailVerified?: unknown;
  aud?: string;
  iss?: string;
  /** Epoch em segundos; padrao: daqui a 1 hora. */
  exp?: number;
  /** Epoch em segundos do `iat`; padrao: agora. */
  iat?: number;
  /** Assina com outra chave (assinatura invalida para o verificador). */
  signWithOtherKey?: boolean;
}

/**
 * Par de chaves local + verificador REAL (jose) que confia nele: exercita assinatura, iss, aud, exp e
 * email_verified sem rede. `networkDown` simula falha do endpoint JWKS do Google.
 */
export async function createGoogleFixture(clientId = TEST_CLIENT_ID) {
  const good = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const state = { networkDown: false };
  const verifier: GoogleVerifier = createGoogleVerifier({
    clientId,
    getKey: async () => {
      if (state.networkDown) throw new TypeError('fetch failed');
      return good.publicKey as CryptoKey;
    },
  });
  const mint = async (o: MintOptions = {}): Promise<string> => {
    const claims: Record<string, unknown> = {
      email: o.email ?? 'pessoa@example.invalid',
      email_verified: 'emailVerified' in o ? o.emailVerified : true,
    };
    if (o.name !== null) claims.name = o.name ?? 'Pessoa de Teste';
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer(o.iss ?? 'https://accounts.google.com')
      .setAudience(o.aud ?? clientId)
      .setSubject(o.sub ?? `g-${randomBytes(8).toString('hex')}`)
      .setIssuedAt(o.iat)
      .setExpirationTime(o.exp ?? Math.floor(Date.now() / 1000) + 3600);
    return jwt.sign((o.signWithOtherKey ? other : good).privateKey);
  };
  return { clientId, verifier, mint, state };
}

export type GoogleFixture = Awaited<ReturnType<typeof createGoogleFixture>>;
