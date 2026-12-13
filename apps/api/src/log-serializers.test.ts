import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { serializeError, serializeRequest, truncateIp } from './log-serializers.js';

const EMAIL = 'maria.secreta@example.com';
const HASH = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo';

function pgError(): Error {
  const err = new Error('new row for relation "users" violates check constraint "ck_users_x"');
  return Object.assign(err, {
    name: 'error',
    severity: 'ERROR',
    code: '23514',
    constraint: 'ck_users_x',
    table: 'users',
    detail: `Failing row contains (1, ${EMAIL}, ${HASH}).`,
    where: `valor ${EMAIL}`,
    hint: HASH,
    internalQuery: `INSERT ... ${EMAIL}`,
    parameters: [EMAIL, HASH],
  });
}

describe('serializeError', () => {
  it('erro pg: remove detail/where/hint/valores e mantem identificadores', () => {
    const json = JSON.stringify(serializeError(pgError()));
    expect(json).not.toContain(EMAIL);
    expect(json).not.toContain(HASH);
    expect(json).not.toContain('Failing row');
    const out = serializeError(pgError()) as Record<string, unknown>;
    expect(out).toMatchObject({ code: '23514', constraint: 'ck_users_x', table: 'users' });
    expect(out).not.toHaveProperty('detail');
    expect(out).not.toHaveProperty('parameters');
    expect(out).not.toHaveProperty('internalQuery');
  });

  it('trunca a message do pg', () => {
    const err = Object.assign(new Error('x'.repeat(500)), { severity: 'ERROR', code: '22P02' });
    expect((serializeError(err) as { message: string }).message).toHaveLength(200);
  });

  it('erro nao-pg segue serializado com tipo, message, stack e code', () => {
    const err = Object.assign(new TypeError('falhou'), { code: 'ECONNRESET' });
    expect(serializeError(err)).toMatchObject({
      type: 'TypeError',
      message: 'falhou',
      code: 'ECONNRESET',
      stack: expect.stringContaining('falhou') as string,
    });
  });

  it('valor que nao e Error vira objeto simples', () => {
    expect(serializeError('x')).toEqual({ type: 'string', message: 'x', stack: '' });
  });
});

describe('logger da app', () => {
  it('erro pg nao vaza detail no log e a resposta continua 500 generica', async () => {
    let logged = '';
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        logged += chunk.toString();
        cb();
      },
    });
    const unused = async (): Promise<never> => {
      throw new Error('sem db');
    };
    const app = await buildApp({
      config: {
        logLevel: 'info',
        readyTimeoutMs: 200,
        sessionSecret: 'segredo-de-teste-com-mais-de-32-caracteres',
        trustProxy: false,
        allowedOrigins: [],
      },
      db: {
        ping: async () => {
          throw pgError();
        },
        withConnection: unused,
        withTransaction: unused,
        close: async () => {},
      },
      logStream,
    });
    app.get('/boom', async () => {
      throw pgError();
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Erro interno do servidor.' },
    });
    expect(logged).toContain('23514');
    expect(logged).not.toContain(EMAIL);
    expect(logged).not.toContain(HASH);
  });
});

describe('serializeRequest / stripQuery (B2)', () => {
  it('remove query string e fragmento, mantendo o caminho', async () => {
    const { serializeRequest, stripQuery } = await import('./log-serializers.js');
    expect(stripQuery('/admin-api/users?q=ana@x.com')).toBe('/admin-api/users');
    expect(stripQuery('/a/b#frag')).toBe('/a/b');
    expect(stripQuery('/a/b')).toBe('/a/b');
    const out = serializeRequest({
      method: 'GET',
      url: '/admin-api/audit?target=abc',
      ip: '1.2.3.4',
    });
    expect(out.url).toBe('/admin-api/audit');
    expect(JSON.stringify(out)).not.toContain('target=');
  });
});

describe('truncateIp (H7)', () => {
  it('trunca IPv4 em /24, IPv4 mapeado e IPv6 em /48', () => {
    expect(truncateIp('203.0.113.77')).toBe('203.0.113.x');
    expect(truncateIp('::ffff:203.0.113.77')).toBe('203.0.113.x');
    expect(truncateIp('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1::/48');
    expect(truncateIp('2001:db8::1')).toBe('2001:db8::/48');
    expect(truncateIp(undefined)).toBeUndefined();
  });

  it('serializeRequest nunca expoe o IP completo', () => {
    expect(serializeRequest({ method: 'GET', url: '/x?q=1', ip: '198.51.100.9' })).toMatchObject({
      url: '/x',
      remoteAddress: '198.51.100.x',
    });
  });
});
