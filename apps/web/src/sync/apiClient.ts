import {
  AuthSessionResponseSchema,
  CurriculumResponseSchema,
  GoogleAuthResponseSchema,
  MeResponseSchema,
  ProgressResponseSchema,
  ProvidersResponseSchema,
  ReviewDueResponseSchema,
  SyncResponseSchema,
  ACCOUNT_EXPORT_FORMAT,
  ProfileUpdateResponseSchema,
  DeletionCancelledResponseSchema,
  DeletionScheduledResponseSchema,
  type AccountExport,
  type ProfileUpdateRequest,
  type ProfileUpdateResponse,
  type AuthSessionResponse,
  type CurriculumResponse,
  type DeletionCancelRequest,
  type DeletionCancelledResponse,
  type DeletionRequest,
  type DeletionScheduledResponse,
  type GoogleAuthResponse,
  type MeResponse,
  type ProgressResponse,
  type ProvidersResponse,
  type ReviewDueResponse,
  type SyncRequest,
  type SyncResponse,
} from '@cifrai/shared';

/** Resposta de erro da API (`{ error: { code, message } }`) ou falha de leitura da resposta. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** `Retry-After` convertido para ms; `null` se o servidor não mandou. */
    readonly retryAfterMs: number | null = null,
    /** `error.details` da API (ex.: `scheduledFor` do 403 `ACCOUNT_PENDING_DELETION`); valores primitivos. */
    readonly details: Readonly<Record<string, string | number | boolean>> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * 403 `ACCOUNT_DISABLED`/`ACCOUNT_PENDING_DELETION` (ADR-0007): a conta não pode mais usar a sessão. Tratado como
 * sessão expirada (para o laço de retentativas; o outbox fica). A tela de aviso é da F1-26.8.
 */
export const isAccountBlocked = (err: unknown): boolean =>
  err instanceof ApiError &&
  err.status === 403 &&
  (err.code === 'ACCOUNT_DISABLED' || err.code === 'ACCOUNT_PENDING_DELETION');

/** Sem resposta: rede caiu, timeout ou bloqueio (CORS/mixed content). */
export class NetworkError extends Error {
  constructor(message = 'Network request failed') {
    super(message);
    this.name = 'NetworkError';
  }
}

export interface ApiClient {
  sync(request: SyncRequest): Promise<SyncResponse>;
  progress(query?: { tz?: string; days?: number }): Promise<ProgressResponse>;
  reviewDue(limit?: number): Promise<ReviewDueResponse>;
  /** `null` quando o `etag` informado ainda vale (304). */
  /** Conta (ADR-0004): navegador usa cookie `__Host-cifrai_sid` (HttpOnly), por isso `credentials: 'include'`. */
  register(input: {
    email: string;
    password: string;
    displayName?: string;
    /** `YYYY-MM-DD`; o servidor decide a idade mínima (ADR-0006). */
    birthDate: string;
    guardianConsent?: boolean;
  }): Promise<AuthSessionResponse>;
  login(input: { email: string; password: string }): Promise<AuthSessionResponse>;
  /** Provedores de login habilitados (`google: null` = esconder o botão). */
  providers(): Promise<ProvidersResponse>;
  /** `credential` é o ID token do Google: só trafega daqui para a API, nunca é guardado. */
  googleLogin(input: { credential: string }): Promise<GoogleAuthResponse>;
  googleComplete(input: {
    signupToken: string;
    birthDate: string;
    displayName?: string;
    guardianConsent?: boolean;
  }): Promise<GoogleAuthResponse>;
  /** 204; idempotente no servidor. */
  logout(): Promise<void>;
  /** `ApiError` 401 = sem sessão válida. */
  me(): Promise<MeResponse>;
  curriculum(etag?: string): Promise<{ data: CurriculumResponse; etag: string | null } | null>;
  /** Exclusão de conta (ADR-0007): exige sessão e reautenticação. 200 com `scheduledFor`. */
  requestDeletion(input: DeletionRequest): Promise<DeletionScheduledResponse>;
  /** LGPD art. 18, V: exportação dos dados do titular (limite 5/h). Nunca é guardada em cache. */
  exportAccount(): Promise<AccountExport>;
  /** LGPD art. 18, III: corrige nome, fuso, idioma e mão do titular. */
  updateProfile(input: ProfileUpdateRequest): Promise<ProfileUpdateResponse>;
  /** Cancela a exclusão agendada; sem sessão (a conta em exclusão não tem), reautentica no corpo. */
  cancelDeletion(input: DeletionCancelRequest): Promise<DeletionCancelledResponse>;
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** APK/Capacitor (ADR-0004): token opaco enviado como Bearer. No navegador fica ausente (cookie). */
  getToken?: () => string | null;
  timeoutMs?: number;
  now?: () => number;
}

/** `Retry-After` em segundos inteiros ou data HTTP. */
export function parseRetryAfter(value: string | null, nowMs: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, date - nowMs);
}

interface ErrorBody {
  code: string;
  message: string;
  details: Record<string, string | number | boolean>;
}

function readErrorBody(text: string): ErrorBody | null {
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body !== 'object' || body === null || !('error' in body)) return null;
    const error = (body as { error: unknown }).error;
    if (typeof error !== 'object' || error === null) return null;
    const { code, message, details } = error as {
      code?: unknown;
      message?: unknown;
      details?: unknown;
    };
    if (typeof code !== 'string' || typeof message !== 'string') return null;
    const safe: ErrorBody['details'] = {};
    if (typeof details === 'object' && details !== null && !Array.isArray(details)) {
      for (const [key, value] of Object.entries(details)) {
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          safe[key] = value;
        }
      }
    }
    return { code, message, details: safe };
  } catch {
    return null;
  }
}

/** Contrato mínimo de um schema (Zod) sem importar `zod` direto: o web usa os schemas de `@cifrai/shared`. */
interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = options.baseUrl ?? '/api';
  const timeoutMs = options.timeoutMs ?? 20_000;
  const now = options.now ?? Date.now;

  async function call<T>(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'DELETE' | 'PATCH';
      body?: unknown;
      headers?: Record<string, string>;
    },
    schema: Parser<T>,
    allowNotModified = false,
    credentials: RequestCredentials = 'same-origin',
  ): Promise<{ data: T; response: Response } | null> {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const headers: Record<string, string> = { accept: 'application/json', ...init.headers };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    const token = options.getToken?.() ?? null;
    if (token !== null) headers['authorization'] = `Bearer ${token}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let text: string;
    try {
      // `same-origin`: o cookie `__Host-cifrai_sid` só vai à mesma origem (ADR-0004); o `Origin` é do navegador.
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: init.method,
        headers,
        credentials,
        signal: controller.signal,
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      text = response.status === 304 ? '' : await response.text();
    } catch {
      throw new NetworkError();
    } finally {
      clearTimeout(timer);
    }

    if (allowNotModified && response.status === 304) return null;
    if (!response.ok) {
      const body = readErrorBody(text);
      throw new ApiError(
        response.status,
        body?.code ?? `HTTP_${response.status}`,
        body?.message ?? response.statusText,
        parseRetryAfter(response.headers.get('retry-after'), now()),
        body?.details ?? {},
      );
    }
    if (response.status === 204) return { data: undefined as T, response };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new ApiError(response.status, 'BAD_RESPONSE', 'Resposta não é JSON.');
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new ApiError(response.status, 'BAD_RESPONSE', 'Resposta fora do contrato.');
    }
    return { data: parsed.data, response };
  }

  const required = async <T>(
    path: string,
    init: Parameters<typeof call>[1],
    schema: Parser<T>,
  ): Promise<T> => {
    const result = await call(path, init, schema);
    if (result === null) throw new ApiError(0, 'BAD_RESPONSE', 'Resposta vazia.');
    return result.data;
  };

  const authCall = async <T>(
    path: string,
    init: { method: 'GET' | 'POST' | 'DELETE' | 'PATCH'; body?: unknown },
    schema: Parser<T>,
  ): Promise<T> => {
    const result = await call(path, init, schema, false, 'include');
    if (result === null) throw new ApiError(0, 'BAD_RESPONSE', 'Resposta vazia.');
    return result.data;
  };
  // O export é entregue ao titular como o servidor mandou (sem descartar campos novos): só confere o formato.
  const exportParser: Parser<AccountExport> = {
    safeParse: (value) =>
      typeof value === 'object' &&
      value !== null &&
      (value as { format?: unknown }).format === ACCOUNT_EXPORT_FORMAT
        ? { success: true, data: value as AccountExport }
        : { success: false },
  };
  const noBody: Parser<undefined> = { safeParse: () => ({ success: true, data: undefined }) };

  return {
    register: (input) =>
      authCall('/v1/auth/register', { method: 'POST', body: input }, AuthSessionResponseSchema),
    login: (input) =>
      authCall('/v1/auth/login', { method: 'POST', body: input }, AuthSessionResponseSchema),
    providers: () => authCall('/v1/auth/providers', { method: 'GET' }, ProvidersResponseSchema),
    googleLogin: (input) =>
      authCall('/v1/auth/google', { method: 'POST', body: input }, GoogleAuthResponseSchema),
    googleComplete: (input) =>
      authCall(
        '/v1/auth/google/complete',
        { method: 'POST', body: input },
        GoogleAuthResponseSchema,
      ),
    async logout() {
      await authCall('/v1/auth/logout', { method: 'POST' }, noBody);
    },
    me: () => authCall('/v1/auth/me', { method: 'GET' }, MeResponseSchema),
    requestDeletion: (input) =>
      authCall(
        '/v1/account/deletion',
        { method: 'POST', body: input },
        DeletionScheduledResponseSchema,
      ),
    exportAccount: () => authCall('/v1/account/export', { method: 'GET' }, exportParser),
    updateProfile: (input) =>
      authCall(
        '/v1/account/profile',
        { method: 'PATCH', body: input },
        ProfileUpdateResponseSchema,
      ),
    cancelDeletion: (input) =>
      authCall(
        '/v1/account/deletion',
        { method: 'DELETE', body: input },
        DeletionCancelledResponseSchema,
      ),
    sync: (request) => required('/v1/sync', { method: 'POST', body: request }, SyncResponseSchema),
    progress(query = {}) {
      const params = new URLSearchParams();
      if (query.tz !== undefined) params.set('tz', query.tz);
      if (query.days !== undefined) params.set('days', String(query.days));
      const qs = params.size > 0 ? `?${params.toString()}` : '';
      return required(`/v1/progress${qs}`, { method: 'GET' }, ProgressResponseSchema);
    },
    reviewDue: (limit) =>
      required(
        `/v1/review/due${limit === undefined ? '' : `?limit=${limit}`}`,
        { method: 'GET' },
        ReviewDueResponseSchema,
      ),
    async curriculum(etag) {
      const result = await call(
        '/v1/curriculum',
        { method: 'GET', ...(etag === undefined ? {} : { headers: { 'if-none-match': etag } }) },
        CurriculumResponseSchema,
        true,
      );
      return result === null
        ? null
        : { data: result.data, etag: result.response.headers.get('etag') };
    },
  };
}
