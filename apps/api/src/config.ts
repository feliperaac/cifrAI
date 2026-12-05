import { isIP } from 'node:net';
import { z } from 'zod';

// Variaveis vazias no compose (VAR=) chegam como string vazia; tratamos como ausentes.
const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const opt = <T extends z.ZodType>(schema: T) => z.preprocess(emptyToUndefined, schema);

const PROXY_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);

/** IP, CIDR (`10.0.0.0/8`, `fd00::/8`) ou apelido do proxy-addr (`loopback`, `linklocal`, `uniquelocal`). */
function isTrustedProxyEntry(entry: string): boolean {
  if (PROXY_KEYWORDS.has(entry)) return true;
  const [addr, prefix, ...rest] = entry.split('/');
  const family = isIP(addr ?? '');
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * `false` (padrao) ou lista separada por virgula de IPs/CIDRs dos proxies confiaveis. `true` e rejeitado de
 * proposito: confiaria em qualquer X-Forwarded-For e deixaria o limite por IP forjavel.
 */
const trustProxySchema = z
  .string()
  .default('false')
  .transform((v, ctx): false | string[] => {
    const raw = v.trim();
    if (raw.toLowerCase() === 'false') return false;
    const entries = raw
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x !== '');
    if (entries.length === 0 || !entries.every(isTrustedProxyEntry)) {
      ctx.addIssue({
        code: 'custom',
        message: "use 'false' ou uma lista de IP/CIDR do proxy separada por virgula (nunca 'true')",
      });
      return z.NEVER;
    }
    return entries;
  });

const envSchema = z.object({
  NODE_ENV: opt(z.enum(['development', 'test', 'production']).default('production')),
  API_HOST: opt(z.string().default('0.0.0.0')),
  API_PORT: opt(z.coerce.number().int().min(1).max(65535).default(3000)),
  LOG_LEVEL: opt(z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info')),
  ORACLE_HOST: opt(z.string().default('host.docker.internal')),
  ORACLE_PORT: opt(z.coerce.number().int().min(1).max(65535).default(1521)),
  ORACLE_SERVICE: z.string().min(1),
  ORACLE_USER: opt(z.string().default('CIFRAI_APP')),
  ORACLE_PASSWORD: z.string().min(1),
  ORACLE_SCHEMA: opt(
    z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_$#]{0,127}$/)
      .default('CIFRAI_MIG'),
  ),
  ORACLE_POOL_MAX: opt(z.coerce.number().int().min(1).max(50).default(4)),
  // Segredo do HMAC do token de sessao (ADR-0004). Minimo de 32 caracteres; gerar com `openssl rand -base64 48`.
  SESSION_SECRET: z
    .string()
    .min(32)
    .refine(
      (v) => !v.startsWith('CHANGE_ME'),
      'defina um valor real (placeholder do .env.example)',
    ),
  // IP/CIDR do proxy (Caddy) cujo X-Forwarded-For e confiavel; 'false' (padrao) ignora o cabecalho.
  TRUST_PROXY: opt(trustProxySchema),
  // Origens extras aceitas na checagem anti-CSRF (alem da propria origem), separadas por virgula.
  APP_ORIGINS: opt(z.string().default('')),
  READY_TIMEOUT_MS: opt(z.coerce.number().int().min(100).max(30000).default(2000)),
  // Curriculo como codigo (packages/content/units). Padrao: ../../packages/content/units a partir do cwd.
  CONTENT_DIR: opt(z.string().optional()),
  // Parametros do sync (ADR-0002); os padroes sao os aceitos pelo usuario.
  STREAK_BACKFILL_DAYS: opt(z.coerce.number().int().min(0).max(60).default(7)),
  GUEST_CLAIM_MAX_AGE_DAYS: opt(z.coerce.number().int().min(1).max(365).default(30)),
  // Cota de eventos gravados por usuario por dia UTC e teto de guestIds por usuario (F1-22).
  SYNC_DAILY_EVENT_QUOTA: opt(z.coerce.number().int().min(1).max(1_000_000).default(500)),
  GUEST_CLAIMS_MAX_PER_USER: opt(z.coerce.number().int().min(1).max(100).default(3)),
  SYNC_RATE_PER_USER_PER_MIN: opt(z.coerce.number().int().min(1).max(10000).default(30)),
  SYNC_RATE_PER_IP_PER_MIN: opt(z.coerce.number().int().min(1).max(10000).default(60)),
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  oracle: {
    connectString: string;
    user: string;
    password: string;
    poolMax: number;
    /** Schema dono das tabelas (CURRENT_SCHEMA); o CIFRAI_APP nao tem objetos proprios. */
    schema: string;
  };
  sessionSecret: string;
  /** `false` ou lista de IP/CIDR repassada ao `trustProxy` do Fastify. */
  trustProxy: false | string[];
  allowedOrigins: string[];
  readyTimeoutMs: number;
  /** Diretorio das unidades de conteudo; undefined = padrao relativo ao cwd. */
  contentDir: string | undefined;
  progress: ProgressConfig;
}

export interface ProgressConfig {
  streakBackfillDays: number;
  guestClaimMaxAgeDays: number;
  syncPerUserPerMin: number;
  syncPerIpPerMin: number;
  dailyEventQuota: number;
  maxGuestClaimsPerUser: number;
}

export const DEFAULT_PROGRESS_CONFIG: ProgressConfig = {
  streakBackfillDays: 7,
  guestClaimMaxAgeDays: 30,
  syncPerUserPerMin: 30,
  syncPerIpPerMin: 60,
  dailyEventQuota: 500,
  maxGuestClaimsPerUser: 3,
};

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Configuracao invalida: ${problems.join('; ')}`);
    this.name = 'ConfigError';
  }
}

/** Valida o ambiente. As mensagens citam so o nome da variavel, nunca o valor (senha). */
export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => `${i.path.join('.') || '(env)'}: ${i.message}`),
    );
  }
  const e = parsed.data;
  return {
    nodeEnv: e.NODE_ENV,
    host: e.API_HOST,
    port: e.API_PORT,
    logLevel: e.LOG_LEVEL,
    oracle: {
      connectString: `${e.ORACLE_HOST}:${e.ORACLE_PORT}/${e.ORACLE_SERVICE}`,
      user: e.ORACLE_USER,
      password: e.ORACLE_PASSWORD,
      poolMax: e.ORACLE_POOL_MAX,
      schema: e.ORACLE_SCHEMA,
    },
    sessionSecret: e.SESSION_SECRET,
    trustProxy: e.TRUST_PROXY,
    allowedOrigins: e.APP_ORIGINS.split(',')
      .map((o) => o.trim())
      .filter((o) => o !== ''),
    readyTimeoutMs: e.READY_TIMEOUT_MS,
    contentDir: e.CONTENT_DIR,
    progress: {
      streakBackfillDays: e.STREAK_BACKFILL_DAYS,
      guestClaimMaxAgeDays: e.GUEST_CLAIM_MAX_AGE_DAYS,
      syncPerUserPerMin: e.SYNC_RATE_PER_USER_PER_MIN,
      syncPerIpPerMin: e.SYNC_RATE_PER_IP_PER_MIN,
      dailyEventQuota: e.SYNC_DAILY_EVENT_QUOTA,
      maxGuestClaimsPerUser: e.GUEST_CLAIMS_MAX_PER_USER,
    },
  };
}
