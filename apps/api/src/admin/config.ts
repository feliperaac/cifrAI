import type { PostgresConfig } from '../config.js';

/** Papel de banco do back-office (ADR-0007). Fixo no codigo: o plugin admin nunca usa o `cifrai_app` nem a DATABASE_URL. */
export const BACKOFFICE_DB_USER = 'cifrai_backoffice';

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

  const rawHmac = val(env, 'DELETION_HMAC_KEY');
  const hmacKey = rawHmac && !isPlaceholder(rawHmac) ? decodeKey(rawHmac) : undefined;
  if (!hmacKey || hmacKey.length < 32) {
    problems.push('DELETION_HMAC_KEY: base64 de pelo menos 32 bytes (openssl rand -base64 32)');
  }
  const version = Number(val(env, 'DELETION_HMAC_KEY_VERSION') ?? '1');
  if (!Number.isInteger(version) || version < 1 || version > 32767) {
    problems.push('DELETION_HMAC_KEY_VERSION: inteiro entre 1 e 32767');
  }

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
  postgres: PostgresConfig;
  totpKey: Buffer;
}

/** Banco do back-office para CLIs que nao usam o TOTP (verify-audit, reapply-deletions). */
export function loadBackofficeDbConfig(env: Env): PostgresConfig {
  const password = val(env, 'PG_BACKOFFICE_PASSWORD');
  const port = Number(val(env, 'PG_PORT') ?? '5432');
  const problems: string[] = [];
  if (!password) problems.push('PG_BACKOFFICE_PASSWORD');
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('PG_PORT');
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

/** Config minima do CLI (so banco do back-office e chave do TOTP); sem origem, sessao nem Cloudflare. */
export function loadAdminCliConfig(env: Env): AdminCliConfig {
  const problems: string[] = [];
  const password = val(env, 'PG_BACKOFFICE_PASSWORD');
  if (!password) problems.push('PG_BACKOFFICE_PASSWORD');
  const rawTotp = val(env, 'ADMIN_TOTP_KEY');
  const totpKey = rawTotp && !isPlaceholder(rawTotp) ? decodeKey(rawTotp) : undefined;
  if (!totpKey || totpKey.length !== 32) problems.push('ADMIN_TOTP_KEY (base64 de 32 bytes)');
  const port = Number(val(env, 'PG_PORT') ?? '5432');
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push('PG_PORT');
  if (problems.length > 0 || !password || !totpKey) {
    throw new Error(`Configuracao invalida do CLI admin: ${problems.join(', ')}`);
  }
  return {
    totpKey,
    postgres: {
      connectionString: undefined,
      host: val(env, 'PG_HOST') ?? 'localhost',
      port,
      database: val(env, 'PG_DATABASE') ?? 'cifrai',
      user: BACKOFFICE_DB_USER,
      password,
      poolMax: 1,
    },
  };
}
