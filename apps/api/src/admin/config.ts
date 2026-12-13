import type { PostgresConfig } from '../config.js';

/** Papel de banco do back-office (ADR-0007). Fixo no codigo: o plugin admin nunca usa o `cifrai_app` nem a DATABASE_URL. */
export const BACKOFFICE_DB_USER = 'cifrai_backoffice';

/** Papel do agendador de exclusao/purga (V022, N1): so EXECUTE em 3 funcoes `bo_*`; sem SELECT, sem sessao admin. */
export const SCHEDULER_DB_USER = 'cifrai_scheduler';

export interface AdminConfig {
  /** Origem exata do admin (ex.: `https://admin.exemplo.com`); unica aceita em `Origin` e em `Host`. */
  origin: string;
  /** Credencial do papel `cifrai_backoffice` (pool proprio, nunca o do app). */
  postgres: PostgresConfig;
  /** HMAC do token de sessao admin e do token CSRF; distinto do SESSION_SECRET. */
  sessionSecret: string;
  /** AES-256-GCM do segredo TOTP em repouso (32 bytes). */
  totpKey: Buffer;
  /** HMAC do `user_id` no `deletion_ledger` (>= 32 bytes) e a versao dela; usados pelo executor (F1-26.6b). */
  deletionHmac: { secret: Buffer; version: number };
  /** Somente dev/test: cookie sem `__Host-`/Secure para http://localhost. Recusado em producao. */
  insecureDevCookie: boolean;
  /** Cloudflare Access; ausente em dev, obrigatorio em producao. */
  cloudflareAccess: { teamDomain: string; audience: string } | undefined;
}

export interface AdminConfigResult {
  admin: AdminConfig | undefined;
  problems: string[];
}

type Env = Record<string, string | undefined>;
const val = (env: Env, k: string): string | undefined => {
  const v = env[k];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
};
const TRUE = new Set(['1', 'true', 'yes']);
const isPlaceholder = (v: string) => v.startsWith('CHANGE_ME') || v.startsWith('dev_');

/** Chave binaria em base64/base64url; o tamanho vem do chamador. Nunca devolve o valor em mensagem de erro. */
export function decodeKey(raw: string): Buffer | undefined {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) return undefined;
  const buf = Buffer.from(raw, 'base64');
  return buf.length > 0 ? buf : undefined;
}

function parseOrigin(raw: string, allowHttp: boolean): string | undefined {
  try {
    const u = new URL(raw);
    const okProto = u.protocol === 'https:' || (allowHttp && u.protocol === 'http:');
    if (!okProto || u.origin !== raw || u.username || u.password) return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

/** HMAC do ledger de exclusao (DELETION_HMAC_KEY + versao); compartilhado pelo plugin admin e pelo agendador. */
function parseDeletionHmac(
  env: Env,
  problems: string[],
): { secret: Buffer; version: number } | undefined {
  const rawHmac = val(env, 'DELETION_HMAC_KEY');
  const hmacKey = rawHmac && !isPlaceholder(rawHmac) ? decodeKey(rawHmac) : undefined;
  let ok = true;
  if (!hmacKey || hmacKey.length < 32) {
    problems.push('DELETION_HMAC_KEY: base64 de pelo menos 32 bytes (openssl rand -base64 32)');
    ok = false;
  }
  const version = Number(val(env, 'DELETION_HMAC_KEY_VERSION') ?? '1');
  if (!Number.isInteger(version) || version < 1 || version > 32767) {
    problems.push('DELETION_HMAC_KEY_VERSION: inteiro entre 1 e 32767');
    ok = false;
  }
  return ok && hmacKey ? { secret: hmacKey, version } : undefined;
}

export interface WorkerConfig {
  /** Pool do agendador: papel `cifrai_scheduler` (PG_SCHEDULER_PASSWORD); nunca o `cifrai_backoffice` nem o ops. */
  postgres: PostgresConfig;
  deletionHmac: { secret: Buffer; version: number };
}

/**
 * Credenciais minimas do agendador de exclusao/purga (A1/N1), independentes do plugin admin: so a senha do papel
 * `cifrai_scheduler` e o HMAC do ledger. Sem TOTP, sessao admin nem Cloudflare.
 */
export function loadWorkerConfig(
  env: Env,
  ctx: { nodeEnv: 'development' | 'test' | 'production'; postgres: PostgresConfig },
): { worker: WorkerConfig | undefined; problems: string[] } {
  const problems: string[] = [];
  const hmac = parseDeletionHmac(env, problems);
  const password = val(env, 'PG_SCHEDULER_PASSWORD');
  if (!password) problems.push('PG_SCHEDULER_PASSWORD: obrigatoria para o agendador de exclusao');
  else if (ctx.nodeEnv === 'production' && isPlaceholder(password)) {
    problems.push('PG_SCHEDULER_PASSWORD: placeholder');
  }
  if (problems.length > 0 || !hmac || !password) return { worker: undefined, problems };
  return {
    worker: {
      postgres: {
        connectionString: undefined,
        host: ctx.postgres.host,
        port: ctx.postgres.port,
        database: ctx.postgres.database,
        user: SCHEDULER_DB_USER,
        password,
        // B9: as duas tarefas (exclusoes e purga) podem rodar juntas; cada uma segura 1 conexao do lock advisory (transacao
        // aberta) e usa outra para a consulta/execucao: ate 4 simultaneas.
        poolMax: 4,
      },
      deletionHmac: hmac,
    },
    problems,
  };
}

/**
 * Plugin admin desligado por padrao (`ADMIN_ENABLED` ausente/0): nada e exigido e nenhuma rota `/admin-api` existe.
 * Ligado, TODAS as protecoes do ADR-0007 sao exigidas na partida; em producao inclui o Cloudflare Access.
 */
export function loadAdminConfig(
  env: Env,
  ctx: {
    nodeEnv: 'development' | 'test' | 'production';
    sessionSecret: string;
    postgres: PostgresConfig;
  },
): AdminConfigResult {
  if (!TRUE.has((val(env, 'ADMIN_ENABLED') ?? '').toLowerCase()))
    return { admin: undefined, problems: [] };
  const problems: string[] = [];
  const prod = ctx.nodeEnv === 'production';

  const insecureDevCookie = TRUE.has((val(env, 'ADMIN_DEV_INSECURE_COOKIE') ?? '').toLowerCase());
  if (insecureDevCookie && prod) {
    problems.push('ADMIN_DEV_INSECURE_COOKIE: nao permitido em producao');
  }

  const rawOrigin = val(env, 'ADMIN_ORIGIN');
  const origin = rawOrigin ? parseOrigin(rawOrigin, insecureDevCookie && !prod) : undefined;
  if (!origin) {
    problems.push(
      'ADMIN_ORIGIN: defina a origem https exata (ex.: https://admin.exemplo.com, sem barra final); http so com ADMIN_DEV_INSECURE_COOKIE=1 fora de producao',
    );
  }

  const sessionSecret = val(env, 'ADMIN_SESSION_SECRET');
  if (!sessionSecret || sessionSecret.length < 32 || isPlaceholder(sessionSecret)) {
    problems.push('ADMIN_SESSION_SECRET: minimo de 32 caracteres e valor real (nao o placeholder)');
  } else if (sessionSecret === ctx.sessionSecret) {
    problems.push('ADMIN_SESSION_SECRET: deve ser diferente de SESSION_SECRET');
  }

  const rawTotp = val(env, 'ADMIN_TOTP_KEY');
  const totpKey = rawTotp && !isPlaceholder(rawTotp) ? decodeKey(rawTotp) : undefined;
  if (!totpKey || totpKey.length !== 32) {
    problems.push('ADMIN_TOTP_KEY: base64 de exatamente 32 bytes (openssl rand -base64 32)');
  }

  const hmac = parseDeletionHmac(env, problems);
  const hmacKey = hmac?.secret;
  const version = hmac?.version ?? 1;

  const boPassword = val(env, 'PG_BACKOFFICE_PASSWORD');
  if (!boPassword) problems.push('PG_BACKOFFICE_PASSWORD: obrigatoria com ADMIN_ENABLED=1');
  else if (prod && isPlaceholder(boPassword)) problems.push('PG_BACKOFFICE_PASSWORD: placeholder');

  const team = val(env, 'CF_ACCESS_TEAM_DOMAIN');
  const aud = val(env, 'CF_ACCESS_AUD');
  if ((team === undefined) !== (aud === undefined)) {
    problems.push('CF_ACCESS_TEAM_DOMAIN e CF_ACCESS_AUD: defina os dois ou nenhum');
  } else if (team !== undefined && !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/i.test(team)) {
    problems.push('CF_ACCESS_TEAM_DOMAIN: use o dominio do time (sem https://)');
  }
  if (prod && (team === undefined || aud === undefined)) {
    problems.push(
      'CF_ACCESS_TEAM_DOMAIN/CF_ACCESS_AUD: obrigatorios em producao (Cloudflare Access, ADR-0007)',
    );
  }

  if (problems.length > 0 || !origin || !sessionSecret || !totpKey || !hmacKey || !boPassword) {
    return { admin: undefined, problems };
  }
  return {
    admin: {
      origin,
      postgres: {
        connectionString: undefined,
        host: ctx.postgres.host,
        port: ctx.postgres.port,
        database: ctx.postgres.database,
        user: BACKOFFICE_DB_USER,
        password: boPassword,
        poolMax: 3, // +1 reservada ao lock advisory do agendador (F1-26.6f)
      },
      sessionSecret,
      totpKey,
      deletionHmac: { secret: hmacKey, version },
      insecureDevCookie,
      cloudflareAccess: team && aud ? { teamDomain: team, audience: aud } : undefined,
    },
    problems,
  };
}

export interface AdminCliConfig {
  /** Pool do papel `cifrai_backoffice_ops` (so CLI; A2). */
  ops: PostgresConfig;
  totpKey: Buffer;
}

/** Papel so-CLI (A2): EXECUTE exclusivo nas funcoes de criacao/ativacao, reset de TOTP, reapply e verificacao de auditoria. */
export const BACKOFFICE_OPS_DB_USER = 'cifrai_backoffice_ops';

function portOf(env: Env, problems: string[]): number {
  const port = Number(val(env, 'PG_PORT') ?? '5432');
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('PG_PORT');
  return port;
}

/**
 * Banco do papel ops, lido SO pelas CLIs (nunca pelo processo da API publica). A senha vem de PG_BACKOFFICE_OPS_PASSWORD, que
 * existe apenas no shell da VM.
 */
export function loadOpsDbConfig(env: Env): PostgresConfig {
  const problems: string[] = [];
  const password = val(env, 'PG_BACKOFFICE_OPS_PASSWORD');
  if (!password) problems.push('PG_BACKOFFICE_OPS_PASSWORD (senha do papel cifrai_backoffice_ops)');
  const port = portOf(env, problems);
  if (problems.length > 0 || !password) {
    throw new Error(`Configuracao invalida do CLI admin: ${problems.join(', ')}`);
  }
  return {
    connectionString: undefined,
    host: val(env, 'PG_HOST') ?? 'localhost',
    port,
    database: val(env, 'PG_DATABASE') ?? 'cifrai',
    user: BACKOFFICE_OPS_DB_USER,
    password,
    poolMax: 1,
  };
}

/** Banco do `cifrai_backoffice` para as CLIs que ainda leem views/lookup (reset-totp, reapply-deletions). */
export function loadBackofficeDbConfig(env: Env): PostgresConfig {
  const password = val(env, 'PG_BACKOFFICE_PASSWORD');
  const problems: string[] = [];
  if (!password) problems.push('PG_BACKOFFICE_PASSWORD');
  const port = portOf(env, problems);
  if (problems.length > 0 || !password) {
    throw new Error(`Configuracao invalida do CLI admin: ${problems.join(', ')}`);
  }
  return {
    connectionString: undefined,
    host: val(env, 'PG_HOST') ?? 'localhost',
    port,
    database: val(env, 'PG_DATABASE') ?? 'cifrai',
    user: BACKOFFICE_DB_USER,
    password,
    poolMax: 1,
  };
}

/** Config minima do CLI de criacao/ativacao (papel ops e chave do TOTP); sem origem, sessao nem Cloudflare. */
export function loadAdminCliConfig(env: Env): AdminCliConfig {
  const rawTotp = val(env, 'ADMIN_TOTP_KEY');
  const totpKey = rawTotp && !isPlaceholder(rawTotp) ? decodeKey(rawTotp) : undefined;
  const missing: string[] = [];
  let ops: PostgresConfig | undefined;
  try {
    ops = loadOpsDbConfig(env);
  } catch (err) {
    missing.push((err as Error).message.replace('Configuracao invalida do CLI admin: ', ''));
  }
  if (!totpKey || totpKey.length !== 32) missing.push('ADMIN_TOTP_KEY (base64 de 32 bytes)');
  if (missing.length > 0 || !ops || !totpKey) {
    throw new Error(`Configuracao invalida do CLI admin: ${missing.join(', ')}`);
  }
  return { totpKey, ops };
}
