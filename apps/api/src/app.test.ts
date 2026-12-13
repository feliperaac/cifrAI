import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { buildApp } from './app.js';
import type { Database } from './db/postgres.js';

const config = {
  logLevel: 'info',
  readyTimeoutMs: 200,
  sessionSecret: 'segredo-de-teste-com-mais-de-32-caracteres',
  trustProxy: false,
  allowedOrigins: [] as string[],
} as const;
const unused = async (): Promise<never> => {
  throw new Error('fakeDb: sem acesso a dados neste teste');
};
const fakeDb = (ping: Database['ping']): Database => ({
  ping,
  withConnection: unused,
  withTransaction: unused,
  close: async () => {},
});

describe('GET /health', () => {
  it('responde 200 sem tocar no banco', async () => {
    const ping = vi.fn();
    const app = await buildApp({ config, db: fakeDb(ping), silent: true });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(ping).not.toHaveBeenCalled();
    expect(res.headers['x-request-id']).toBeTruthy();
  });
});

describe('GET /ready', () => {
  it('200 quando o banco responde', async () => {
    const app = await buildApp({ config, db: fakeDb(async () => {}), silent: true });
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ready' });
  });

  it('503 sem vazar detalhes quando o banco falha', async () => {
    const db = fakeDb(async () => {
      throw new Error('connection refused: segredo-interno host=10.0.0.1');
    });
    const app = await buildApp({ config, db, silent: true });
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      error: { code: 'NOT_READY', message: 'Servico indisponivel.' },
    });
    expect(res.body).not.toContain('connection refused');
    expect(res.body).not.toContain('10.0.0.1');
  });

  it('503 quando o banco excede o timeout', async () => {
    const db = fakeDb(() => new Promise<void>(() => {}));
    const app = await buildApp({ config, db, silent: true });
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('NOT_READY');
  });
});

describe('tratamento de erros', () => {
  it('404 no formato unico', async () => {
    const app = await buildApp({ config, db: fakeDb(async () => {}), silent: true });
    const res = await app.inject({ method: 'GET', url: '/nao-existe' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Rota inexistente.' } });
  });

  it('500 generico sem stack nem mensagem interna', async () => {
    const app = await buildApp({ config, db: fakeDb(async () => {}), silent: true });
    app.get('/boom', async () => {
      throw new Error('SELECT * FROM segredo falhou');
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Erro interno do servidor.' },
    });
    expect(res.body).not.toContain('SELECT');
    expect(res.body).not.toContain('at ');
  });

  it('400 VALIDATION_ERROR para ZodError', async () => {
    const app = await buildApp({ config, db: fakeDb(async () => {}), silent: true });
    app.post('/echo', async (req) => z.object({ name: z.string().min(1) }).parse(req.body));
    const res = await app.inject({ method: 'POST', url: '/echo', payload: { name: '' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('400 para JSON malformado e 413 para payload grande', async () => {
    const app = await buildApp({ config, db: fakeDb(async () => {}), silent: true });
    app.post('/echo', async (req) => req.body);
    const bad = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{oops',
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('BAD_REQUEST');
    const big = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ x: 'a'.repeat(200 * 1024) }),
    });
    expect(big.statusCode).toBe(413);
    expect(big.json().error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('logging', () => {
  it('emite JSON com requestId e redige credenciais', async () => {
    const chunks: string[] = [];
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(String(chunk));
        cb();
      },
    });
    const app = await buildApp({ config, db: fakeDb(async () => {}), logStream });
    app.post('/login', async (req) => {
      req.log.info({ body: { password: 'senha-super-secreta' } }, 'login attempt');
      return {};
    });
    await app.inject({
      method: 'POST',
      url: '/login',
      headers: { authorization: 'Bearer abc123', cookie: 'sid=xyz789' },
      payload: {},
    });
    await app.close();
    const out = chunks.join('');
    const lines = out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.every((l) => typeof l.requestId === 'string')).toBe(true);
    expect(out).not.toContain('senha-super-secreta');
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('xyz789');
  });
});

describe('H3b: timeouts do servidor HTTP', () => {
  it('aplica os valores da config no http.Server', async () => {
    const http = {
      requestTimeoutMs: 20_000,
      headersTimeoutMs: 5_000,
      keepAliveTimeoutMs: 61_000,
      connectionTimeoutMs: 90_000,
      globalRatePerIpPerMin: 300,
      readyRatePerIpPerMin: 30,
      healthRatePerIpPerMin: 60,
    };
    const app = await buildApp({ config, db: fakeDb(async () => {}), silent: true });
    await app.close();
    const custom = await buildApp({
      config: { ...config, http },
      db: fakeDb(async () => {}),
      silent: true,
    });
    expect(custom.server.requestTimeout).toBe(20_000);
    expect(custom.server.headersTimeout).toBe(5_000);
    expect(custom.server.keepAliveTimeout).toBe(61_000);
    expect(custom.server.timeout).toBe(90_000);
    await custom.close();
  });

  it('padroes seguros: request 30 s, headers 10 s, keepAlive acima do idle do Caddy', async () => {
    const app = await buildApp({ config, db: fakeDb(async () => {}), silent: true });
    expect(app.server.requestTimeout).toBe(30_000);
    expect(app.server.headersTimeout).toBe(10_000);
    expect(app.server.keepAliveTimeout).toBeGreaterThan(120_000);
    await app.close();
  });
});

describe('H8: limites globais', () => {
  const lowHttp = {
    requestTimeoutMs: 30_000,
    headersTimeoutMs: 10_000,
    keepAliveTimeoutMs: 125_000,
    connectionTimeoutMs: 130_000,
    globalRatePerIpPerMin: 10,
    readyRatePerIpPerMin: 3,
    healthRatePerIpPerMin: 4,
  };

  it('teto global por IP soma todas as rotas e responde 429 no formato unico', async () => {
    const app = await buildApp({
      config: {
        ...config,
        http: { ...lowHttp, globalRatePerIpPerMin: 5, healthRatePerIpPerMin: 100 },
      },
      db: fakeDb(async () => {}),
      silent: true,
    });
    for (let i = 0; i < 5; i++) {
      const path = i % 2 === 0 ? '/health' : '/nada-aqui';
      await app.inject({ method: 'GET', url: path, remoteAddress: '198.51.100.1' });
    }
    const res = await app.inject({ method: 'GET', url: '/health', remoteAddress: '198.51.100.1' });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('RATE_LIMITED');
    expect(res.headers['retry-after']).toBeTruthy();
    const other = await app.inject({
      method: 'GET',
      url: '/health',
      remoteAddress: '198.51.100.2',
    });
    expect(other.statusCode).toBe(200);
    await app.close();
  });

  it('/health e /ready tem limite proprio por IP', async () => {
    const app = await buildApp({
      config: { ...config, http: lowHttp },
      db: fakeDb(async () => {}),
      silent: true,
    });
    const codes = [];
    for (let i = 0; i < 4; i++) {
      codes.push((await app.inject({ method: 'GET', url: '/ready' })).statusCode);
    }
    expect(codes).toEqual([200, 200, 200, 429]);
    expect((await app.inject({ method: 'GET', url: '/ready' })).json().error.code).toBe(
      'RATE_LIMITED',
    );
    await app.close();
  });

  it('/ready: rajada concorrente e repeticoes em 1 s fazem um unico ping; falha nao e cacheada', async () => {
    const ping = vi.fn(async () => {});
    const app = await buildApp({
      config: {
        ...config,
        http: { ...lowHttp, readyRatePerIpPerMin: 1000, globalRatePerIpPerMin: 1000 },
      },
      db: fakeDb(ping),
      silent: true,
    });
    await Promise.all(
      Array.from({ length: 20 }, () => app.inject({ method: 'GET', url: '/ready' })),
    );
    await app.inject({ method: 'GET', url: '/ready' });
    expect(ping).toHaveBeenCalledTimes(1);
    await app.close();

    const failing = vi.fn(async () => {
      throw new Error('down');
    });
    const app2 = await buildApp({
      config: {
        ...config,
        http: { ...lowHttp, readyRatePerIpPerMin: 1000, globalRatePerIpPerMin: 1000 },
      },
      db: fakeDb(failing),
      silent: true,
    });
    await app2.inject({ method: 'GET', url: '/ready' });
    await app2.inject({ method: 'GET', url: '/ready' });
    expect(failing).toHaveBeenCalledTimes(2);
    await app2.close();
  });

  it('trustProxy: X-Forwarded-For so vale vindo do proxy confiavel', async () => {
    const mk = (trustProxy: false | string[]) =>
      buildApp({
        config: {
          ...config,
          trustProxy,
          http: { ...lowHttp, globalRatePerIpPerMin: 2, healthRatePerIpPerMin: 100 },
        },
        db: fakeDb(async () => {}),
        silent: true,
      });
    // Peer NAO confiavel forjando XFF: cada requisicao conta para o IP do peer (3a = 429).
    const untrusted = await mk(['172.31.250.10']);
    const hit = (a: typeof untrusted, xff: string, peer: string) =>
      a.inject({
        method: 'GET',
        url: '/health',
        remoteAddress: peer,
        headers: { 'x-forwarded-for': xff },
      });
    await hit(untrusted, '1.1.1.1', '198.51.100.7');
    await hit(untrusted, '1.1.1.2', '198.51.100.7');
    expect((await hit(untrusted, '1.1.1.3', '198.51.100.7')).statusCode).toBe(429);
    // Peer = Caddy: o IP vem do XFF, clientes distintos nao dividem o teto.
    const trusted = await mk(['172.31.250.10']);
    for (const ip of ['1.1.1.1', '1.1.1.1', '2.2.2.2']) {
      expect((await hit(trusted, ip, '172.31.250.10')).statusCode).toBe(200);
    }
    expect((await hit(trusted, '1.1.1.1', '172.31.250.10')).statusCode).toBe(429);
    await Promise.all([untrusted.close(), trusted.close()]);
  });
});
