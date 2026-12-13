import { errors } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../errors.js';
import { createGoogleFixture, type GoogleFixture } from '../test-support/google-fixtures.js';
import { createGoogleVerifier } from './google.js';

let fx: GoogleFixture;
beforeAll(async () => {
  fx = await createGoogleFixture();
});

const failure = async (p: Promise<unknown>): Promise<AppError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error('esperava falha');
};

describe('createGoogleVerifier', () => {
  it('aceita token valido e normaliza e-mail e nome', async () => {
    const id = await fx.verifier.verify(
      await fx.mint({ sub: 's1', email: 'Pessoa@Example.INVALID', name: '  Ana\u0000 Lima ' }),
    );
    expect(id).toEqual({ sub: 's1', email: 'pessoa@example.invalid', displayName: 'Ana Lima' });
  });

  it('aceita o emissor sem esquema (accounts.google.com)', async () => {
    const id = await fx.verifier.verify(await fx.mint({ iss: 'accounts.google.com' }));
    expect(id.sub).toBeTruthy();
  });

  it('nome ausente ou so espacos vira null; nome gigante e truncado em 80', async () => {
    expect((await fx.verifier.verify(await fx.mint({ name: null }))).displayName).toBeNull();
    expect((await fx.verifier.verify(await fx.mint({ name: '   ' }))).displayName).toBeNull();
    const long = (await fx.verifier.verify(await fx.mint({ name: 'x'.repeat(500) }))).displayName;
    expect(long).toHaveLength(80);
  });

  it.each([
    ['aud errado', { aud: 'outro' }],
    ['iss errado', { iss: 'https://accounts.google.com.evil.test' }],
    ['expirado', { exp: Math.floor(Date.now() / 1000) - 60 }],
    ['email_verified=false', { emailVerified: false }],
    ['email_verified ausente', { emailVerified: undefined }],
    ['e-mail invalido', { email: 'sem-arroba' }],
    ['outra chave', { signWithOtherKey: true }],
  ])('%s: 401 GOOGLE_TOKEN_INVALID', async (_n, mint) => {
    const err = await failure(fx.verifier.verify(await fx.mint(mint)));
    expect(err).toMatchObject({ statusCode: 401, code: 'GOOGLE_TOKEN_INVALID' });
  });

  it('tolera 5 s de diferenca de relogio, mas nao 1 minuto', async () => {
    const now = Math.floor(Date.now() / 1000);
    await expect(fx.verifier.verify(await fx.mint({ exp: now - 2 }))).resolves.toBeTruthy();
    await expect(fx.verifier.verify(await fx.mint({ exp: now - 60 }))).rejects.toBeInstanceOf(
      AppError,
    );
  });

  it('reautenticacao (maxAgeSeconds): aceita iat recente; velho, futuro ou ausente = 401 REAUTH_REQUIRED', async () => {
    const now = Math.floor(Date.now() / 1000);
    const opts = { maxAgeSeconds: 300 };
    await expect(fx.verifier.verify(await fx.mint({ iat: now - 120 }), opts)).resolves.toBeTruthy();
    for (const iat of [now - 3600 + 10, now - 600, now + 120]) {
      const err = await failure(fx.verifier.verify(await fx.mint({ iat, exp: now + 7200 }), opts));
      expect(err).toMatchObject({ statusCode: 401, code: 'REAUTH_REQUIRED' });
    }
    // Sem a opcao (login), token de 10 min continua valido.
    await expect(fx.verifier.verify(await fx.mint({ iat: now - 600 }))).resolves.toBeTruthy();
  });

  it('JWT com alg diferente de RS256 e rejeitado (401)', async () => {
    const header = Buffer.from('{"alg":"none"}').toString('base64url');
    const body = Buffer.from('{"sub":"x"}').toString('base64url');
    const err = await failure(fx.verifier.verify(`${header}.${body}.`));
    expect(err.code).toBe('GOOGLE_TOKEN_INVALID');
  });

  it('falha de rede, timeout do JWKS e JWKS invalido: 503 GOOGLE_UNAVAILABLE retentavel', async () => {
    const token = await fx.mint();
    const make = (thrown: unknown) =>
      createGoogleVerifier({
        clientId: fx.clientId,
        getKey: async () => {
          throw thrown;
        },
      });
    for (const thrown of [
      new TypeError('fetch failed'),
      new errors.JWKSTimeout(),
      new errors.JWKSInvalid('malformado'),
      new errors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response'),
    ]) {
      const err = await failure(make(thrown).verify(token));
      expect(err).toMatchObject({
        statusCode: 503,
        code: 'GOOGLE_UNAVAILABLE',
        retryAfterSeconds: 5,
      });
    }
  });

  it('chave nao encontrada no JWKS e token invalido (401), nao indisponibilidade', async () => {
    const v = createGoogleVerifier({
      clientId: fx.clientId,
      getKey: async () => {
        throw new errors.JWKSNoMatchingKey();
      },
    });
    const err = await failure(v.verify(await fx.mint()));
    expect(err.code).toBe('GOOGLE_TOKEN_INVALID');
  });

  it('a mensagem do erro nao ecoa o token', async () => {
    const token = await fx.mint({ aud: 'x' });
    const err = await failure(fx.verifier.verify(token));
    expect(err.message).not.toContain(token);
    expect(err.message).not.toContain(token.split('.')[1]!);
  });
});
