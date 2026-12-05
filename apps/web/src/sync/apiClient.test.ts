import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, NetworkError, parseRetryAfter } from './apiClient';
import { snapshotOf, syncState } from './testSupport';

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    ...init,
  });

describe('parseRetryAfter', () => {
  it('segundos e data HTTP', () => {
    expect(parseRetryAfter('3', 0)).toBe(3000);
    expect(parseRetryAfter(null, 0)).toBeNull();
    expect(parseRetryAfter('lixo', 0)).toBeNull();
    const now = Date.parse('2026-11-15T12:00:00Z');
    expect(parseRetryAfter('Sun, 15 Nov 2026 12:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('Sun, 15 Nov 2026 11:00:00 GMT', now)).toBe(0);
  });
});

describe('cliente HTTP', () => {
  const request = {
    deviceId: '0b1c2d3e-4f50-4162-8374-95a6b7c8d9e0',
    sentAt: '2026-11-15T12:00:00.000Z',
    events: [{ eventId: '0b1c2d3e-4f50-4162-8374-95a6b7c8d9e1' }],
  };
  const okSync = { results: [], state: syncState(), serverTime: '2026-11-15T12:00:01.000Z' };

  it('POST /api/v1/sync com credentials same-origin, JSON e sem Authorization', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(okSync));
    const api = createApiClient({ fetchImpl });
    expect(await api.sync(request)).toEqual(okSync);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/sync');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(JSON.parse(init.body as string)).toEqual(request);
    expect(init.headers).toMatchObject({ 'content-type': 'application/json' });
    expect(init.headers).not.toHaveProperty('authorization');
  });

  it('envia Bearer quando há provedor de token (APK)', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(snapshotOf()));
    await createApiClient({ fetchImpl, getToken: () => 'tok' }).progress({
      tz: 'America/Rio_Branco',
      days: 7,
    });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/progress?tz=America%2FRio_Branco&days=7');
    expect(init.headers).toMatchObject({ authorization: 'Bearer tok' });
  });

  it('erro no formato { error: { code, message } } vira ApiError com Retry-After', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        json(
          { error: { code: 'DB_BUSY', message: 'Banco ocupado.' } },
          { status: 503, headers: { 'retry-after': '2' } },
        ),
      );
    const error = await createApiClient({ fetchImpl })
      .sync(request)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 503, code: 'DB_BUSY', retryAfterMs: 2000 });
  });

  it('erro sem corpo no formato padrão usa HTTP_<status>', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('<html>', { status: 502 }));
    await expect(createApiClient({ fetchImpl }).sync(request)).rejects.toMatchObject({
      status: 502,
      code: 'HTTP_502',
    });
  });

  it('resposta fora do contrato ou não-JSON é BAD_RESPONSE (nunca confiada)', async () => {
    const wrong = vi.fn().mockResolvedValue(json({ results: 'x' }));
    await expect(createApiClient({ fetchImpl: wrong }).sync(request)).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
    });
    const notJson = vi.fn().mockResolvedValue(new Response('oi', { status: 200 }));
    await expect(createApiClient({ fetchImpl: notJson }).sync(request)).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
    });
  });

  it('falha de rede vira NetworkError', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(createApiClient({ fetchImpl }).sync(request)).rejects.toBeInstanceOf(NetworkError);
  });

  it('timeout aborta a requisição e vira NetworkError', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (_url: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }),
      );
      const pending = createApiClient({ fetchImpl, timeoutMs: 1000 })
        .sync(request)
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toBeInstanceOf(NetworkError);
    } finally {
      vi.useRealTimers();
    }
  });

  it('currículo: 304 devolve null e envia If-None-Match', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 304 }));
    expect(await createApiClient({ fetchImpl }).curriculum('"abc"')).toBeNull();
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ 'if-none-match': '"abc"' });
  });

  it('review/due valida a resposta', async () => {
    const body = { cards: [], dueCount: 0, serverTime: '2026-11-15T12:00:00.000Z' };
    const fetchImpl = vi.fn().mockResolvedValue(json(body));
    expect(await createApiClient({ fetchImpl }).reviewDue(5)).toEqual(body);
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe('/api/v1/review/due?limit=5');
  });

  it('logout: POST com credentials include e 204 sem corpo', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const api = createApiClient({ fetchImpl });
    await expect(api.logout()).resolves.toBeUndefined();
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/v1/auth/logout');
    expect(init).toMatchObject({ method: 'POST', credentials: 'include' });
  });

  it('login: 401 vira ApiError com o código e me valida o contrato', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        json({ error: { code: 'INVALID_CREDENTIALS', message: 'x' } }, { status: 401 }),
      )
      .mockResolvedValueOnce(json({ user: { id: 'nao-e-usuario' } }));
    const api = createApiClient({ fetchImpl });
    await expect(api.login({ email: 'a@b.co', password: 'x' })).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_CREDENTIALS',
    });
    await expect(api.me()).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    expect(fetchImpl.mock.calls[1]?.[1]).toMatchObject({ credentials: 'include' });
  });
});
