import {
  AdminAuditResponseSchema,
  AdminAuthEventsResponseSchema,
  AdminLoginResponseSchema,
  AdminMeResponseSchema,
  AdminMetricsResponseSchema,
  AdminProgressResetsResponseSchema,
  AdminStepUpResponseSchema,
  AdminSyncBatchesResponseSchema,
  AdminUserDetailSchema,
  AdminUserListResponseSchema,
  AdminUserSessionsResponseSchema,
  type AdminAuditQuery,
  type AdminAuditResponse,
  type AdminLoginRequest,
  type AdminLoginResponse,
  type AdminMeResponse,
  type AdminMetricsResponse,
  type AdminUserDetail,
  type AdminUserListQuery,
  type AdminUserListResponse,
} from '@cifrai/shared';

/** Falha da API do admin (`{ error: { code, message } }`) ou resposta fora do contrato. */
export class AdminApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** `Retry-After` em segundos, quando enviado (429). */
    readonly retryAfterSec: number | null = null,
  ) {
    super(code);
    this.name = 'AdminApiError';
  }
}

export class AdminNetworkError extends Error {
  constructor() {
    super('network');
    this.name = 'AdminNetworkError';
  }
}

export const ADMIN_API_BASE: string = import.meta.env.VITE_ADMIN_API_BASE ?? '/admin-api';

export interface LogPage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ActionResult {
  ok: true;
  [key: string]: unknown;
}

export interface AdminApi {
  login(input: AdminLoginRequest): Promise<AdminLoginResponse>;
  logout(): Promise<void>;
  me(): Promise<AdminMeResponse>;
  stepUp(code: string): Promise<string>;
  users(query: Partial<AdminUserListQuery>): Promise<AdminUserListResponse>;
  user(id: string): Promise<AdminUserDetail>;
  /** Itens tipados por `UserLogItem<kind>` na tela (cada `kind` tem seu schema). */
  userLog(id: string, kind: UserLogKind, cursor?: string): Promise<LogPage<unknown>>;
  metrics(range: { from?: string; to?: string }): Promise<AdminMetricsResponse>;
  audit(query: Partial<AdminAuditQuery>): Promise<AdminAuditResponse>;
  /** `path` relativo (ex.: `/users/:id/disable`); `Idempotency-Key` e CSRF viajam em cabeçalhos. */
  action(
    path: string,
    body: { reason: string; immediate?: boolean },
    idempotencyKey: string,
  ): Promise<ActionResult>;
}

const userLogSchemas = {
  'auth-events': AdminAuthEventsResponseSchema,
  'sync-batches': AdminSyncBatchesResponseSchema,
  sessions: AdminUserSessionsResponseSchema,
  'progress-resets': AdminProgressResetsResponseSchema,
} as const;
export type UserLogKind = keyof typeof userLogSchemas;
export type UserLogItem<K extends UserLogKind> = ReturnType<
  (typeof userLogSchemas)[K]['parse']
>['items'][number];

export interface AdminApiOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Token CSRF em memória (nunca em storage). */
  getCsrf: () => string | null;
  /** Chamado a cada resposta autenticada com sucesso (renova o relógio de inatividade). */
  onActivity?: () => void;
  /** 401 em rota autenticada: a sessão acabou. */
  onUnauthorized?: () => void;
  timeoutMs?: number;
}

/** O web não importa `zod` direto: o contrato mínimo de um parser basta (as respostas vêm de `@cifrai/shared`). */
const actionOk = {
  safeParse(v: unknown): { success: true; data: ActionResult } | { success: false } {
    return typeof v === 'object' && v !== null && (v as { ok?: unknown }).ok === true
      ? { success: true, data: v as ActionResult }
      : { success: false };
  },
};
const noBody = {
  safeParse: (): { success: true; data: undefined } => ({ success: true, data: undefined }),
};

function qs(params: Record<string, string | number | undefined>): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') out.set(k, String(v));
  }
  const text = out.toString();
  return text === '' ? '' : `?${text}`;
}

function errorCode(text: string): string | null {
  try {
    const body: unknown = JSON.parse(text);
    const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
    return typeof code === 'string' ? code : null;
  } catch {
    return null;
  }
}

export function createAdminApi(options: AdminApiOptions): AdminApi {
  const base = options.baseUrl ?? ADMIN_API_BASE;
  const timeoutMs = options.timeoutMs ?? 20_000;

  async function call<T>(
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; headers?: Record<string, string> },
    schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
    { authenticated = true }: { authenticated?: boolean } = {},
  ): Promise<T> {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    if (init.method !== 'GET') {
      const csrf = options.getCsrf();
      if (csrf !== null) headers['x-csrf-token'] = csrf;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let text: string;
    try {
      // `include`: o cookie `__Host-` HttpOnly da sessão admin é a única credencial; nada vai para storage.
      response = await fetchImpl(`${base}${path}`, {
        method: init.method,
        headers,
        credentials: 'include',
        cache: 'no-store',
        signal: controller.signal,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      text = await response.text();
    } catch {
      throw new AdminNetworkError();
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const retry = Number(response.headers.get('retry-after'));
      const err = new AdminApiError(
        response.status,
        errorCode(text) ?? `HTTP_${response.status}`,
        Number.isFinite(retry) && retry > 0 ? retry : null,
      );
      if (authenticated && response.status === 401) options.onUnauthorized?.();
      throw err;
    }
    if (response.status === 204) return undefined as T;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new AdminApiError(response.status, 'BAD_RESPONSE');
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new AdminApiError(response.status, 'BAD_RESPONSE');
    if (authenticated) options.onActivity?.();
    return parsed.data;
  }

  const get = <T>(path: string, schema: Parameters<typeof call<T>>[2]) =>
    call(path, { method: 'GET' }, schema);

  return {
    login: (input) =>
      call('/auth/login', { method: 'POST', body: input }, AdminLoginResponseSchema, {
        authenticated: false,
      }),
    async logout() {
      await call('/auth/logout', { method: 'POST' }, noBody, { authenticated: false });
    },
    me: () => get('/me', AdminMeResponseSchema),
    async stepUp(code) {
      const r = await call(
        '/auth/stepup',
        { method: 'POST', body: { code } },
        AdminStepUpResponseSchema,
      );
      return r.stepUpUntil;
    },
    users: (q) =>
      get(
        `/users${qs({
          q: q.q,
          status: q.status,
          provider: q.provider,
          limit: q.limit,
          cursor: q.cursor,
        })}`,
        AdminUserListResponseSchema,
      ),
    user: (id) => get(`/users/${encodeURIComponent(id)}`, AdminUserDetailSchema),
    userLog: (id, kind, cursor) =>
      get<LogPage<unknown>>(
        `/users/${encodeURIComponent(id)}/${kind}${qs({ cursor })}`,
        userLogSchemas[kind] as unknown as Parameters<typeof call<LogPage<unknown>>>[2],
      ),
    metrics: (range) => get(`/metrics/daily${qs(range)}`, AdminMetricsResponseSchema),
    audit: (q) =>
      get(
        `/audit${qs({
          limit: q.limit,
          cursor: q.cursor,
          action: q.action,
          result: q.result,
          target: q.target,
        })}`,
        AdminAuditResponseSchema,
      ),
    action: (path, body, idempotencyKey) =>
      call(
        path,
        { method: 'POST', body, headers: { 'idempotency-key': idempotencyKey } },
        actionOk,
      ) as Promise<ActionResult>,
  };
}
