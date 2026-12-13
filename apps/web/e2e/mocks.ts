import type { Page, Route } from '@playwright/test';

export const json = (
  route: Route,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  route.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) });

export const apiError = (
  route: Route,
  status: number,
  code: string,
  details: Record<string, unknown> = {},
) => json(route, { error: { code, message: 'texto do servidor', details } }, status);

export const STUDENT = {
  id: '0b1c2d3e-4f50-4162-8374-95a6b7c8d9e0',
  email: 'ana@example.invalid',
  displayName: 'Ana',
  timezone: 'America/Rio_Branco',
  locale: 'pt-BR',
  leftHanded: false,
  createdAt: '2026-11-15T15:00:00.000Z',
};

/** Aluno com sessão: `/me` ok, sync indisponível (o outbox fica local), Google desligado. */
export async function mockStudentSession(page: Page): Promise<void> {
  await page.route('**/api/v1/auth/me', (r) => json(r, { user: STUDENT, progressEpoch: 0 }));
  await page.route('**/api/v1/auth/providers', (r) => json(r, { google: null }));
  await page.route('**/api/v1/sync', (r) => apiError(r, 503, 'UNAVAILABLE'));
}
