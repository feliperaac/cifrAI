import { vi } from 'vitest';
import { createAdminSession, setAdminSession, type AdminSession } from './adminSession';

export const ADMIN_ID = '11111111-2222-4333-8444-555555555555';
export const USER_UUID = '0b1c2d3e-4f50-4162-8374-95a6b7c8d9e0';

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
export const apiError = (status: number, code: string, headers: Record<string, string> = {}) =>
  json({ error: { code, message: 'texto do servidor' } }, status, headers);

export const meBody = (role: 'owner' | 'viewer' = 'owner', stepUp: string | null = null) => ({
  admin: { id: ADMIN_ID, email: 'op@example.invalid', role },
  csrfToken: 'csrf-token-1',
  session: {
    idleExpiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    absoluteExpiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(),
  },
  stepUp: { active: stepUp !== null, until: stepUp },
});

export const userDetail = (over: Record<string, unknown> = {}) => ({
  id: USER_UUID,
  email: 'ana@example.invalid',
  displayName: 'Ana',
  status: 'active',
  hasPassword: true,
  hasGoogle: false,
  ageBand: '18+',
  guardianConsentAt: null,
  timezone: 'America/Rio_Branco',
  createdAt: '2026-11-15T15:00:00.000Z',
  disabledAt: null,
  deletionScheduledFor: null,
  xpTotal: 120,
  streakCurrent: 3,
  streakBest: 5,
  progressEpoch: 0,
  lastActivityDate: '2026-12-10',
  ...over,
});

/** Sessão admin de teste com `fetch` falso, já autenticada via `/me`. */
export async function readySession(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  role: 'owner' | 'viewer' = 'owner',
): Promise<{ session: AdminSession; fetchMock: ReturnType<typeof vi.fn> }> {
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/me')) return json(meBody(role));
    return handler(url, init);
  });
  const session = createAdminSession({ fetchImpl: fetchMock as unknown as typeof fetch });
  setAdminSession(session);
  await session.restore();
  return { session, fetchMock };
}

export const headerOf = (init: RequestInit | undefined, name: string): string | undefined =>
  (init?.headers as Record<string, string> | undefined)?.[name];
