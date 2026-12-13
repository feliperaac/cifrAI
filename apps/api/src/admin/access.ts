import { createRemoteJWKSet, jwtVerify } from 'jose';

/** true = JWT do Cloudflare Access valido (assinatura, emissor, `aud`, `exp`). */
export type AccessVerifier = (jwt: string) => Promise<boolean>;

/** Valida `Cf-Access-Jwt-Assertion` com as chaves do time (`/cdn-cgi/access/certs`, cache e rotacao pela `jose`). */
export function createCloudflareAccessVerifier(cfg: {
  teamDomain: string;
  audience: string;
}): AccessVerifier {
  const base = `https://${cfg.teamDomain}`;
  const jwks = createRemoteJWKSet(new URL(`${base}/cdn-cgi/access/certs`), {
    timeoutDuration: 3000,
    cooldownDuration: 30_000,
  });
  return async (jwt) => {
    try {
      await jwtVerify(jwt, jwks, { issuer: base, audience: cfg.audience, algorithms: ['RS256'] });
      return true;
    } catch {
      return false;
    }
  };
}
