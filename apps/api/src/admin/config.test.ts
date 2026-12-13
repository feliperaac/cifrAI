import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../config.js';
import { loadAdminCliConfig, loadBackofficeDbConfig, loadOpsDbConfig } from './config.js';

const base = {
  NODE_ENV: 'development',
  PG_PASSWORD: 'p@ss-secreta',
  SESSION_SECRET: 'segredo-de-teste-com-mais-de-32-caracteres',
};
const key32 = Buffer.alloc(32, 7).toString('base64');
const admin = {
  ...base,
  NODE_ENV: 'development',
  ADMIN_ENABLED: '1',
  ADMIN_ORIGIN: 'https://admin.exemplo.com',
  ADMIN_SESSION_SECRET: 'outro-segredo-admin-com-mais-de-32-caracteres',
  ADMIN_TOTP_KEY: key32,
  DELETION_HMAC_KEY: Buffer.alloc(40, 3).toString('base64'),
  PG_BACKOFFICE_PASSWORD: 'senha-bo',
};
const problems = (env: Record<string, string>) => {
  try {
    loadConfig(env);
    return [];
  } catch (e) {
    return (e as ConfigError).problems;
  }
};

describe('config do plugin admin', () => {
  it('desligado por padrao: sem exigir nada', () => {
    expect(loadConfig(base).admin).toBeUndefined();
    expect(loadConfig({ ...base, ADMIN_ENABLED: '0' }).admin).toBeUndefined();
  });

  it('ligado e valido: papel cifrai_backoffice, pool proprio, versao da chave', () => {
    const a = loadConfig(admin).admin!;
    expect(a.postgres.user).toBe('cifrai_backoffice');
    expect(a.postgres.password).toBe('senha-bo');
    expect(a.postgres.connectionString).toBeUndefined();
    expect(a.totpKey).toHaveLength(32);
    expect(a.deletionHmac.version).toBe(1);
    expect(a.deletionHmac.secret.length).toBeGreaterThanOrEqual(32);
    expect(a.cloudflareAccess).toBeUndefined();
  });

  it('DATABASE_URL (credencial do app) nunca vira a conexao do admin', () => {
    const a = loadConfig({ ...admin, DATABASE_URL: 'postgres://cifrai_app:x@h/cifrai' }).admin!;
    expect(a.postgres.connectionString).toBeUndefined();
    expect(a.postgres.user).toBe('cifrai_backoffice');
  });

  it.each([
    ['ADMIN_ORIGIN', { ADMIN_ORIGIN: '' }],
    ['ADMIN_ORIGIN', { ADMIN_ORIGIN: 'http://admin.exemplo.com' }],
    ['ADMIN_ORIGIN', { ADMIN_ORIGIN: 'https://admin.exemplo.com/' }],
    ['ADMIN_SESSION_SECRET', { ADMIN_SESSION_SECRET: 'curto' }],
    ['ADMIN_SESSION_SECRET', { ADMIN_SESSION_SECRET: base.SESSION_SECRET }],
    ['ADMIN_SESSION_SECRET', { ADMIN_SESSION_SECRET: 'CHANGE_ME_' + 'x'.repeat(40) }],
    ['ADMIN_TOTP_KEY', { ADMIN_TOTP_KEY: Buffer.alloc(16).toString('base64') }],
    ['ADMIN_TOTP_KEY', { ADMIN_TOTP_KEY: 'CHANGE_ME_gerar' }],
    ['DELETION_HMAC_KEY', { DELETION_HMAC_KEY: Buffer.alloc(16).toString('base64') }],
    ['DELETION_HMAC_KEY_VERSION', { DELETION_HMAC_KEY_VERSION: '0' }],
    ['PG_BACKOFFICE_PASSWORD', { PG_BACKOFFICE_PASSWORD: '' }],
    ['CF_ACCESS_TEAM_DOMAIN', { CF_ACCESS_TEAM_DOMAIN: 'time.cloudflareaccess.com' }],
  ])('recusa %s invalido', (name, over) => {
    const p = problems({ ...admin, ...over });
    expect(p.some((x) => x.includes(name))).toBe(true);
  });

  it('mensagens nunca ecoam o valor dos segredos', () => {
    const p = problems({ ...admin, ADMIN_SESSION_SECRET: 'curto-secreto-xyz' }).join(' ');
    expect(p).not.toContain('curto-secreto-xyz');
  });

  it('producao exige Cloudflare Access e recusa o cookie inseguro de dev', () => {
    const prod = { ...admin, NODE_ENV: 'production' };
    expect(problems(prod).some((x) => x.includes('CF_ACCESS'))).toBe(true);
    const ok = loadConfig({
      ...prod,
      CF_ACCESS_TEAM_DOMAIN: 'time.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud123',
    });
    expect(ok.admin?.cloudflareAccess).toEqual({
      teamDomain: 'time.cloudflareaccess.com',
      audience: 'aud123',
    });
    const insecure = problems({
      ...prod,
      CF_ACCESS_TEAM_DOMAIN: 'time.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud123',
      ADMIN_DEV_INSECURE_COOKIE: '1',
    });
    expect(insecure.some((x) => x.includes('ADMIN_DEV_INSECURE_COOKIE'))).toBe(true);
  });

  it('http so em dev com a flag explicita', () => {
    const dev = { ...admin, ADMIN_ORIGIN: 'http://localhost:8080' };
    expect(problems(dev).some((x) => x.includes('ADMIN_ORIGIN'))).toBe(true);
    const a = loadConfig({ ...dev, ADMIN_DEV_INSECURE_COOKIE: '1' }).admin!;
    expect(a.insecureDevCookie).toBe(true);
  });

  it('CLI: exige a senha do papel ops e a chave do TOTP', () => {
    const cfg = loadAdminCliConfig({
      PG_BACKOFFICE_OPS_PASSWORD: 'x',
      ADMIN_TOTP_KEY: key32,
      PG_HOST: 'postgres',
    });
    expect(cfg.ops.user).toBe('cifrai_backoffice_ops');
    expect(cfg.ops.host).toBe('postgres');
    expect(() => loadAdminCliConfig({ ADMIN_TOTP_KEY: key32 })).toThrow(
      /PG_BACKOFFICE_OPS_PASSWORD/,
    );
    // a senha do papel do HTTP nao substitui a do ops
    expect(() =>
      loadAdminCliConfig({ ADMIN_TOTP_KEY: key32, PG_BACKOFFICE_PASSWORD: 'x' }),
    ).toThrow(/PG_BACKOFFICE_OPS_PASSWORD/);
    expect(() => loadOpsDbConfig({})).toThrow(/PG_BACKOFFICE_OPS_PASSWORD/);
    expect(loadBackofficeDbConfig({ PG_BACKOFFICE_PASSWORD: 'x' }).user).toBe('cifrai_backoffice');
  });

  it('API publica: nao le nem exige PG_BACKOFFICE_OPS_PASSWORD', () => {
    expect(JSON.stringify(loadConfig(admin).admin)).not.toContain('cifrai_backoffice_ops');
    expect(
      loadConfig({ ...admin, PG_BACKOFFICE_OPS_PASSWORD: 'segredo-ops' }).admin?.postgres.user,
    ).toBe('cifrai_backoffice');
  });
});

describe('config do agendador (F1-26.6f, A1)', () => {
  const worker = {
    ...base,
    PG_BACKOFFICE_PASSWORD: 'senha-bo',
    DELETION_HMAC_KEY: admin.DELETION_HMAC_KEY,
  };
  const noAdmin: Record<string, string> = { ...admin };
  delete noAdmin.ADMIN_ENABLED;

  it('dev/test: desligado por padrao', () => {
    expect(loadConfig({ ...admin }).scheduler).toBeUndefined();
    expect(loadConfig(base).scheduler).toBeUndefined();
  });
  it('ligado com admin: intervalos padrao 60 s e 6 h, configuraveis; reaproveita a credencial do admin', () => {
    expect(loadConfig({ ...admin, SCHEDULER_ENABLED: '1' }).scheduler).toMatchObject({
      deletionsIntervalMs: 60_000,
      purgeIntervalMs: 21_600_000,
      postgres: { user: 'cifrai_backoffice', password: 'senha-bo' },
    });
    expect(
      loadConfig({
        ...admin,
        SCHEDULER_ENABLED: 'true',
        SCHEDULER_DELETIONS_INTERVAL_SECONDS: '15',
        SCHEDULER_PURGE_INTERVAL_SECONDS: '3600',
      }).scheduler,
    ).toMatchObject({ deletionsIntervalMs: 15_000, purgeIntervalMs: 3_600_000 });
  });
  it('A1: funciona SEM ADMIN_ENABLED, com so a senha do papel e o HMAC; sem eles recusa', () => {
    const sch = loadConfig({ ...worker, SCHEDULER_ENABLED: '1' });
    expect(sch.admin).toBeUndefined();
    expect(sch.scheduler?.postgres.user).toBe('cifrai_backoffice');
    expect(sch.scheduler?.deletionHmac.secret.length).toBeGreaterThanOrEqual(32);
    const p = problems({ ...base, SCHEDULER_ENABLED: '1' }).join(' ');
    expect(p).toContain('PG_BACKOFFICE_PASSWORD');
    expect(p).toContain('DELETION_HMAC_KEY');
  });
  it('A1: em producao o padrao e LIGADO (sem ADMIN_ENABLED) e exige as credenciais', () => {
    const prod = { ...worker, NODE_ENV: 'production' };
    expect(loadConfig(prod).scheduler).toBeDefined();
    expect(problems({ ...base, NODE_ENV: 'production' }).join(' ')).toContain('DELETION_HMAC_KEY');
  });
  it('A1: em producao, desligar sem declarar executor externo e recusado', () => {
    const prod = { ...base, NODE_ENV: 'production', SCHEDULER_ENABLED: '0' };
    expect(problems(prod).join(' ')).toContain('DELETION_EXECUTOR_EXTERNAL');
    expect(loadConfig({ ...prod, DELETION_EXECUTOR_EXTERNAL: '1' }).scheduler).toBeUndefined();
  });
  it('valor invalido e intervalos fora dos limites', () => {
    expect(problems({ ...worker, SCHEDULER_ENABLED: 'talvez' }).join(' ')).toContain(
      'SCHEDULER_ENABLED',
    );
    expect(
      problems({
        ...admin,
        SCHEDULER_ENABLED: '1',
        SCHEDULER_DELETIONS_INTERVAL_SECONDS: '1',
      }).join(' '),
    ).toContain('SCHEDULER_DELETIONS_INTERVAL_SECONDS');
  });
});
