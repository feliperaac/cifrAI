export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    /** Se definido, a resposta leva `Retry-After` (segundos). */
    public readonly retryAfterSeconds?: number,
    /** Dados extras de codigo especifico (ex.: `scheduledFor` em ACCOUNT_PENDING_DELETION); nunca dado de terceiros. */
    public readonly details?: Record<string, string | number | boolean>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, string | number | boolean> };
}

export const errorBody = (
  code: string,
  message: string,
  details?: Record<string, string | number | boolean>,
): ErrorBody => ({
  error: { code, message, ...(details ? { details } : {}) },
});

const CODE_BY_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
};

export const codeForStatus = (status: number): string => CODE_BY_STATUS[status] ?? 'BAD_REQUEST';
