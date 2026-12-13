const PG_MESSAGE_MAX = 200;
const SQLSTATE = /^[0-9A-Z]{5}$/;

export interface SerializedError {
  type: string;
  message: string;
  stack: string;
  [key: string]: unknown;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Erros do `pg` (DatabaseError) trazem `severity` e um SQLSTATE em `code`. */
export function isPgError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as Record<string, unknown>;
  return typeof e.severity === 'string' && typeof e.code === 'string' && SQLSTATE.test(e.code);
}

/**
 * Serializer de `err` do logger. Erros do pg perdem `detail`, `where`, `hint`, `internalQuery`,
 * parametros e demais campos: o `detail` de uma violacao de CHECK/UNIQUE traz a linha inteira
 * (e-mail, hash), que o redact por caminho nao alcanca. Mantem so o que identifica a falha.
 */
export function serializeError(err: unknown): SerializedError {
  if (!(err instanceof Error)) {
    return { type: typeof err, message: String(err).slice(0, PG_MESSAGE_MAX), stack: '' };
  }
  if (!isPgError(err)) {
    const out: SerializedError = {
      type: err.constructor.name,
      message: err.message,
      stack: err.stack ?? '',
    };
    const code = str((err as { code?: unknown }).code);
    if (code) out.code = code;
    return out;
  }
  const e = err as Error & Record<string, unknown>;
  const out: SerializedError = {
    type: 'DatabaseError',
    message: err.message.slice(0, PG_MESSAGE_MAX),
    stack: '',
  };
  for (const k of ['code', 'severity', 'constraint', 'table', 'schema', 'column'] as const) {
    const v = str(e[k]);
    if (v) out[k] = v;
  }
  // So os frames: a 1a linha do stack repete a mensagem original, sem truncar.
  out.stack = (err.stack ?? '')
    .split('\n')
    .filter((l) => /^\s+at /.test(l))
    .join('\n');
  return out;
}

/** Remove query string e fragmento de uma URL de requisicao (a busca do admin leva e-mail/nome na query; B2). */
export function stripQuery(url: string): string {
  const i = url.search(/[?#]/);
  return i === -1 ? url : url.slice(0, i);
}

/**
 * H7: o IP do cliente nos logs de aplicacao vai truncado (IPv4 /24, IPv6 /48): basta para correlacionar abuso por rede, sem
 * identificar a pessoa. O IP completo so existe em user_auth_events/sync_batches (purgados em 90 dias, bo_purge_expired_logs).
 */
export function truncateIp(ip: string | undefined): string | undefined {
  if (!ip) return ip;
  const v4 = /^(?:::ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/i.exec(ip);
  if (v4) return `${v4[1]}.x`;
  if (!ip.includes(':')) return undefined;
  const head = (ip.split('%')[0] ?? '').split('::')[0] ?? '';
  const groups = head
    .split(':')
    .filter((g) => g !== '')
    .slice(0, 3);
  return `${groups.join(':')}::/48`;
}

interface LoggableRequest {
  method?: string;
  url?: string;
  host?: string | undefined;
  hostname?: string | undefined;
  ip?: string | undefined;
  socket?: { remotePort?: number | undefined };
}

/** Serializer de `req`: mesmos campos do padrao do Fastify, mas com a URL sem query string. */
export function serializeRequest(req: LoggableRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: stripQuery(req.url ?? ''),
    host: req.host ?? req.hostname,
    remoteAddress: truncateIp(req.ip),
    remotePort: req.socket?.remotePort,
  };
}
