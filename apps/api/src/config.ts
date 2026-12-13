import { isIP } from 'node:net';
import { z } from 'zod';
import {
  loadAdminConfig,
  loadWorkerConfig,
  type AdminConfig,
  type WorkerConfig,
} from './admin/config.js';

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

const envObject = z.object({
  NODE_ENV: opt(z.enum(['development', 'test', 'production']).default('production')),
  API_HOST: opt(z.string().default('0.0.0.0')),
  API_PORT: opt(z.coerce.number().int().min(1).max(65535).default(3000)),
  LOG_LEVEL: opt(z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info')),
  // PostgreSQL (ADR-0005): DATABASE_URL (postgres://...) ou PG_HOST/PG_PORT/PG_DATABASE/PG_USER/PG_PASSWORD.
  DATABASE_URL: opt(
    z
      .string()
      .refine((v) => /^postgres(ql)?:\/\/\S+$/.test(v), 'use uma URL postgres:// ou postgresql://')
      .optional(),
  ),
  PG_HOST: opt(z.string().default('localhost')),
  PG_PORT: opt(z.coerce.number().int().min(1).max(65535).default(5432)),
  PG_DATABASE: opt(z.string().default('cifrai')),
  PG_USER: opt(z.string().default('cifrai_app')),
  PG_PASSWORD: opt(z.string().min(1).optional()),
  PG_POOL_MAX: opt(z.coerce.number().int().min(1).max(50).default(4)),
  // Segredo do HMAC do token de sessao (ADR-0004). Minimo de 32 caracteres; gerar com `openssl rand -base64 48`.
  SESSION_SECRET: z
    .string()
    .min(32)
    .refine(
      (v) => !v.startsWith('CHANGE_ME'),
      'defina um valor real (placeholder do .env.example)',
    ),
  // Client ID publico do Google (ADR-0006); ausente = login Google desligado. Sem Client Secret (fluxo ID token).
  GOOGLE_CLIENT_ID: opt(z.string().max(256).optional()),
  // IP/CIDR do proxy (Caddy) cujo X-Forwarded-For e confiavel; 'false' (padrao) ignora o cabecalho.
  TRUST_PROXY: opt(trustProxySchema),
  // Origens extras aceitas na checagem anti-CSRF (alem da propria origem), separadas por virgula.
  APP_ORIGINS: opt(z.string().default('')),
  // H3b: timeouts do servidor HTTP (ms). headers <= request; keepAlive < connection (0 desliga o teto de socket ocioso).
  // keepAlive 125 s > idle de 2 min do Caddy, para a API nunca fechar antes do proxy (corrida de conexao reaproveitada).
  HTTP_REQUEST_TIMEOUT_MS: opt(z.coerce.number().int().min(1000).max(600000).default(30000)),
  HTTP_HEADERS_TIMEOUT_MS: opt(z.coerce.number().int().min(1000).max(120000).default(10000)),
  HTTP_KEEPALIVE_TIMEOUT_MS: opt(z.coerce.number().int().min(1000).max(600000).default(125000)),
  HTTP_CONNECTION_TIMEOUT_MS: opt(z.coerce.number().int().min(0).max(900000).default(130000)),
  // H8: teto global por IP (todas as rotas somadas), alem dos limites por rota; /health e /ready tem limite proprio.
  GLOBAL_RATE_PER_IP_PER_MIN: opt(z.coerce.number().int().min(10).max(100000).default(300)),
  READY_RATE_PER_IP_PER_MIN: opt(z.coerce.number().int().min(1).max(10000).default(30)),
  HEALTH_RATE_PER_IP_PER_MIN: opt(z.coerce.number().int().min(1).max(10000).default(60)),
  READY_TIMEOUT_MS: opt(z.coerce.number().int().min(100).max(30000).default(2000)),
  // Curriculo como codigo (packages/content/units). Padrao: ../../packages/content/units a partir do cwd.
  CONTENT_DIR: opt(z.string().optional()),
  // So dev/test: diretorios extras de conteudo (separados por virgula), ex.: as unidades de fixture
  // u97..u99 (`packages/content/dev-units`) quando o web roda com VITE_DEV_FIXTURES=1. Recusado em producao.
  CONTENT_EXTRA_DIRS: opt(z.string().default('')),
  // Parametros do sync (ADR-0002); os padroes sao os aceitos pelo usuario.
  STREAK_BACKFILL_DAYS: opt(z.coerce.number().int().min(0).max(60).default(7)),
  GUEST_CLAIM_MAX_AGE_DAYS: opt(z.coerce.number().int().min(1).max(365).default(30)),
  // Cota de eventos gravados por usuario por dia UTC e teto de guestIds por usuario (F1-22).
  SYNC_DAILY_EVENT_QUOTA: opt(z.coerce.number().int().min(1).max(1_000_000).default(500)),
  GUEST_CLAIMS_MAX_PER_USER: opt(z.coerce.number().int().min(1).max(100).default(3)),
  SYNC_RATE_PER_USER_PER_MIN: opt(z.coerce.number().int().min(1).max(10000).default(30)),
  SYNC_RATE_PER_IP_PER_MIN: opt(z.coerce.number().int().min(1).max(10000).default(60)),
  // Agendador in-process (F1-26.6f/A1): exclusoes vencidas e purga de logs. Independe do ADMIN_ENABLED; exige
  // PG_SCHEDULER_PASSWORD (papel cifrai_scheduler) e DELETION_HMAC_KEY. Vazio = ligado em producao, desligado em dev/test. UMA replica (o lock
  // advisory evita execucao dupla, mas o agendador nao foi pensado para varias).
  SCHEDULER_ENABLED: opt(z.string().default('')),
  SCHEDULER_DELETIONS_INTERVAL_SECONDS: opt(z.coerce.number().int().min(5).max(86400).default(60)),
  SCHEDULER_PURGE_INTERVAL_SECONDS: opt(z.coerce.number().int().min(60).max(604800).default(21600)),
});

const envSchema = envObject;

const isTrue = (v: string | undefined): boolean =>
  ['1', 'true', 'yes'].includes((v ?? '').trim().toLowerCase());

export function parseSchedulerMode(
  raw: string,
  nodeEnv: 'development' | 'test' | 'production',
): 'on' | 'off' | 'invalid' {
  const v = raw.trim().toLowerCase();
  if (v === '') return nodeEnv === 'production' ? 'on' : 'off';
  if (['1', 'true', 'yes'].includes(v)) return 'on';
  if (['0', 'false', 'no'].includes(v)) return 'off';
  return 'invalid';
}

/** Texto fixo de reconhecimento exigido junto de `DELETION_EXECUTOR_EXTERNAL=1` (N3). */
export const EXTERNAL_EXECUTOR_ACK = 'executor-externo-existe-e-e-monitorado';

const isSet = (v: string | undefined) => v !== undefined && v.trim() !== '';

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  postgres: PostgresConfig;
  sessionSecret: string;
  /** Client ID do Google; undefined = login Google desligado (503 GOOGLE_NOT_CONFIGURED). */
  googleClientId: string | undefined;
  /** `false` ou lista de IP/CIDR repassada ao `trustProxy` do Fastify. */
  trustProxy: false | string[];
  allowedOrigins: string[];
  readyTimeoutMs: number;
  http: HttpConfig;
  /** Diretorio das unidades de conteudo; undefined = padrao relativo ao cwd. */
  contentDir: string | undefined;
  contentExtraDirs: string[];
  progress: ProgressConfig;
  /** Plugin `/admin-api` (ADR-0007); undefined = desligado (padrao). */
  admin: AdminConfig | undefined;
  /** Agendador in-process (F1-26.6f/A1); ligado por padrao em producao, independente de `admin`. */
  scheduler: SchedulerConfig | undefined;
}

export interface SchedulerConfig {
  /** Credencial do papel de banco do agendador (independente do plugin admin). */
  postgres: PostgresConfig;
  deletionHmac: { secret: Buffer; version: number };
  deletionsIntervalMs: number;
  purgeIntervalMs: number;
}

export interface PostgresConfig {
  /** Quando presente, tem precedencia sobre host/port/database/user/password. */
  connectionString: string | undefined;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string | undefined;
  poolMax: number;
}

export interface ProgressConfig {
  streakBackfillDays: number;
  guestClaimMaxAgeDays: number;
  syncPerUserPerMin: number;
  syncPerIpPerMin: number;
  dailyEventQuota: number;
  maxGuestClaimsPerUser: number;
}

export interface HttpConfig {
  requestTimeoutMs: number;
  headersTimeoutMs: number;
  keepAliveTimeoutMs: number;
  /** 0 = sem teto de socket ocioso. */
  connectionTimeoutMs: number;
  globalRatePerIpPerMin: number;
  readyRatePerIpPerMin: number;
  healthRatePerIpPerMin: number;
}

export const DEFAULT_HTTP_CONFIG: HttpConfig = {
  requestTimeoutMs: 30_000,
  headersTimeoutMs: 10_000,
  keepAliveTimeoutMs: 125_000,
  connectionTimeoutMs: 130_000,
  globalRatePerIpPerMin: 300,
  readyRatePerIpPerMin: 30,
  healthRatePerIpPerMin: 60,
};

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
  const problems = parsed.success
    ? []
    : parsed.error.issues.map((i) => `${i.path.join('.') || '(env)'}: ${i.message}`);
  if (parsed.success) {
    const d = parsed.data;
    if (d.HTTP_HEADERS_TIMEOUT_MS > d.HTTP_REQUEST_TIMEOUT_MS) {
      problems.push('HTTP_HEADERS_TIMEOUT_MS: nao pode exceder HTTP_REQUEST_TIMEOUT_MS');
    }
    if (
      d.HTTP_CONNECTION_TIMEOUT_MS !== 0 &&
      d.HTTP_KEEPALIVE_TIMEOUT_MS >= d.HTTP_CONNECTION_TIMEOUT_MS
    ) {
      problems.push('HTTP_KEEPALIVE_TIMEOUT_MS: precisa ser menor que HTTP_CONNECTION_TIMEOUT_MS');
    }
  }
  // Credencial do banco: DATABASE_URL (que ja carrega a senha) ou PG_PASSWORD; checada mesmo se outro campo falhou.
  if (!isSet(env.DATABASE_URL) && !isSet(env.PG_PASSWORD)) {
    problems.push('PG_PASSWORD: defina PG_PASSWORD (ou DATABASE_URL)');
  }
  if (parsed.success && parsed.data.NODE_ENV === 'production' && isSet(env.CONTENT_EXTRA_DIRS)) {
    problems.push('CONTENT_EXTRA_DIRS: nao permitido em producao (conteudo de fixture so em dev)');
  }
  const adminResult = parsed.success
    ? loadAdminConfig(env, {
        nodeEnv: parsed.data.NODE_ENV,
        sessionSecret: parsed.data.SESSION_SECRET,
        postgres: {
          connectionString: undefined,
          host: parsed.data.PG_HOST,
          port: parsed.data.PG_PORT,
          database: parsed.data.PG_DATABASE,
          user: parsed.data.PG_USER,
          password: undefined,
          poolMax: parsed.data.PG_POOL_MAX,
        },
      })
    : { admin: undefined, problems: [] };
  problems.push(...adminResult.problems);
  // Agendador (A1): a exclusao pedida pelo titular e a purga de retencao NAO dependem do admin. Em producao o padrao e LIGADO;
  // desligar la exige declarar que um executor externo (CLI/worker) cuida das exclusoes.
  let worker: WorkerConfig | undefined;
  if (parsed.success) {
    const mode = parseSchedulerMode(parsed.data.SCHEDULER_ENABLED, parsed.data.NODE_ENV);
    if (mode === 'invalid') {
      problems.push('SCHEDULER_ENABLED: use 1/true/yes ou 0/false/no (vazio = ligado em producao)');
    } else if (mode === 'off' && parsed.data.NODE_ENV === 'production') {
      if (!isTrue(env.DELETION_EXECUTOR_EXTERNAL)) {
        problems.push(
          'SCHEDULER_ENABLED: desligado em producao deixa a exclusao de conta sem executor; use um executor externo e declare DELETION_EXECUTOR_EXTERNAL=1',
        );
      } else if ((env.DELETION_EXECUTOR_EXTERNAL_ACK ?? '').trim() !== EXTERNAL_EXECUTOR_ACK) {
        // N3: hoje NAO existe executor externo no repositorio; declarar um exige reconhecer o risco por escrito.
        problems.push(
          `DELETION_EXECUTOR_EXTERNAL_ACK: com DELETION_EXECUTOR_EXTERNAL=1 defina DELETION_EXECUTOR_EXTERNAL_ACK=${EXTERNAL_EXECUTOR_ACK} (confirma que um executor externo existe, roda e e monitorado)`,
        );
      }
    } else if (mode === 'on') {
      // N1: pool PROPRIO do papel cifrai_scheduler, com ou sem admin (nunca reaproveita o do cifrai_backoffice).
      {
        const w = loadWorkerConfig(env, {
          nodeEnv: parsed.data.NODE_ENV,
          postgres: {
            connectionString: undefined,
            host: parsed.data.PG_HOST,
            port: parsed.data.PG_PORT,
            database: parsed.data.PG_DATABASE,
            user: parsed.data.PG_USER,
            password: undefined,
            poolMax: parsed.data.PG_POOL_MAX,
          },
        });
        problems.push(...w.problems.map((p) => `agendador: ${p}`));
        worker = w.worker;
      }
    }
  }
  if (!parsed.success || problems.length > 0) throw new ConfigError(problems);
  const e = parsed.data;
  return {
    nodeEnv: e.NODE_ENV,
    host: e.API_HOST,
    port: e.API_PORT,
    logLevel: e.LOG_LEVEL,
    postgres: {
      connectionString: e.DATABASE_URL,
      host: e.PG_HOST,
      port: e.PG_PORT,
      database: e.PG_DATABASE,
      user: e.PG_USER,
      password: e.PG_PASSWORD,
      poolMax: e.PG_POOL_MAX,
    },
    sessionSecret: e.SESSION_SECRET,
    googleClientId: e.GOOGLE_CLIENT_ID?.trim(),
    trustProxy: e.TRUST_PROXY,
    allowedOrigins: e.APP_ORIGINS.split(',')
      .map((o) => o.trim())
      .filter((o) => o !== ''),
    readyTimeoutMs: e.READY_TIMEOUT_MS,
    http: {
      requestTimeoutMs: e.HTTP_REQUEST_TIMEOUT_MS,
      headersTimeoutMs: e.HTTP_HEADERS_TIMEOUT_MS,
      keepAliveTimeoutMs: e.HTTP_KEEPALIVE_TIMEOUT_MS,
      connectionTimeoutMs: e.HTTP_CONNECTION_TIMEOUT_MS,
      globalRatePerIpPerMin: e.GLOBAL_RATE_PER_IP_PER_MIN,
      readyRatePerIpPerMin: e.READY_RATE_PER_IP_PER_MIN,
      healthRatePerIpPerMin: e.HEALTH_RATE_PER_IP_PER_MIN,
    },
    contentDir: e.CONTENT_DIR,
    contentExtraDirs: e.CONTENT_EXTRA_DIRS.split(',')
      .map((d) => d.trim())
      .filter((d) => d !== ''),
    progress: {
      streakBackfillDays: e.STREAK_BACKFILL_DAYS,
      guestClaimMaxAgeDays: e.GUEST_CLAIM_MAX_AGE_DAYS,
      syncPerUserPerMin: e.SYNC_RATE_PER_USER_PER_MIN,
      syncPerIpPerMin: e.SYNC_RATE_PER_IP_PER_MIN,
      dailyEventQuota: e.SYNC_DAILY_EVENT_QUOTA,
      maxGuestClaimsPerUser: e.GUEST_CLAIMS_MAX_PER_USER,
    },
    admin: adminResult.admin,
    scheduler:
      worker && parsed.success
        ? {
            postgres: worker.postgres,
            deletionHmac: worker.deletionHmac,
            deletionsIntervalMs: e.SCHEDULER_DELETIONS_INTERVAL_SECONDS * 1000,
            purgeIntervalMs: e.SCHEDULER_PURGE_INTERVAL_SECONDS * 1000,
          }
        : undefined,
  };
}
