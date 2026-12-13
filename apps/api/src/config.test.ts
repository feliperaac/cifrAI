import { describe, expect, it } from 'vitest';
import { ConfigError, EXTERNAL_EXECUTOR_ACK, loadConfig } from './config.js';

const valid = {
  // Em producao (padrao) o agendador e obrigatorio (A1); aqui so o declaramos externo para testar o resto.
  DELETION_EXECUTOR_EXTERNAL: '1',
  DELETION_EXECUTOR_EXTERNAL_ACK: EXTERNAL_EXECUTOR_ACK,
  SCHEDULER_ENABLED: '0',
  PG_PASSWORD: 'p@ss-secreta',
  SESSION_SECRET: 'segredo-de-teste-com-mais-de-32-caracteres',
};

describe('loadConfig', () => {
  it('CONTENT_EXTRA_DIRS: lista em dev/test, vazia por padrao e recusada em producao', () => {
    expect(loadConfig(valid).contentExtraDirs).toEqual([]);
    expect(
      loadConfig({ ...valid, NODE_ENV: 'development', CONTENT_EXTRA_DIRS: ' /a , /b ,' })
        .contentExtraDirs,
    ).toEqual(['/a', '/b']);
    expect(() =>
      loadConfig({ ...valid, NODE_ENV: 'production', CONTENT_EXTRA_DIRS: '/a' }),
    ).toThrow(ConfigError);
    // NODE_ENV ausente tambem e producao.
    expect(() => loadConfig({ ...valid, CONTENT_EXTRA_DIRS: '/a' })).toThrow(ConfigError);
  });

  it('GOOGLE_CLIENT_ID e opcional: ausente ou vazio = login Google desligado', () => {
    expect(loadConfig(valid).googleClientId).toBeUndefined();
    expect(loadConfig({ ...valid, GOOGLE_CLIENT_ID: '' }).googleClientId).toBeUndefined();
    expect(
      loadConfig({ ...valid, GOOGLE_CLIENT_ID: ' abc.apps.googleusercontent.com ' }).googleClientId,
    ).toBe('abc.apps.googleusercontent.com');
  });

  it('aplica defaults do PostgreSQL', () => {
    const c = loadConfig(valid);
    expect(c.port).toBe(3000);
    expect(c.postgres).toEqual({
      connectionString: undefined,
      host: 'localhost',
      port: 5432,
      database: 'cifrai',
      user: 'cifrai_app',
      password: 'p@ss-secreta',
      poolMax: 4,
    });
    expect(c.nodeEnv).toBe('production');
  });

  it('aceita DATABASE_URL no lugar de PG_PASSWORD e valida o esquema da URL sem vazar o valor', () => {
    const rest = {
      SESSION_SECRET: valid.SESSION_SECRET,
      DELETION_EXECUTOR_EXTERNAL: '1',
      DELETION_EXECUTOR_EXTERNAL_ACK: EXTERNAL_EXECUTOR_ACK,
      SCHEDULER_ENABLED: '0',
    };
    const url = 'postgres://cifrai_app:segredo-na-url@db:5432/cifrai';
    expect(loadConfig({ ...rest, DATABASE_URL: url }).postgres.connectionString).toBe(url);
    try {
      loadConfig({ ...rest, DATABASE_URL: 'mysql://u:segredo-na-url@h/x' });
      expect.unreachable();
    } catch (e) {
      expect((e as ConfigError).message).toContain('DATABASE_URL');
      expect((e as ConfigError).message).not.toContain('segredo-na-url');
    }
  });

  it('PG_* e PG_POOL_MAX configuraveis; pool fora da faixa recusado', () => {
    const c = loadConfig({
      ...valid,
      PG_HOST: 'postgres',
      PG_PORT: '55435',
      PG_DATABASE: 'x',
      PG_USER: 'u',
      PG_POOL_MAX: '8',
    });
    expect(c.postgres).toMatchObject({
      host: 'postgres',
      port: 55435,
      database: 'x',
      user: 'u',
      poolMax: 8,
    });
    expect(() => loadConfig({ ...valid, PG_POOL_MAX: '0' })).toThrow(ConfigError);
  });

  it('limites antiabuso do sync: padroes 500 eventos/dia e 3 claims; configuraveis; invalidos recusados', () => {
    expect(loadConfig(valid).progress).toMatchObject({
      dailyEventQuota: 500,
      maxGuestClaimsPerUser: 3,
    });
    expect(
      loadConfig({ ...valid, SYNC_DAILY_EVENT_QUOTA: '50', GUEST_CLAIMS_MAX_PER_USER: '5' })
        .progress,
    ).toMatchObject({ dailyEventQuota: 50, maxGuestClaimsPerUser: 5 });
    expect(() => loadConfig({ ...valid, SYNC_DAILY_EVENT_QUOTA: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...valid, GUEST_CLAIMS_MAX_PER_USER: 'x' })).toThrow(ConfigError);
  });

  it('le os campos de sessao, proxy e origens', () => {
    const c = loadConfig({
      ...valid,
      TRUST_PROXY: ' 172.18.0.0/16 , 10.0.0.5 ',
      APP_ORIGINS: ' https://a.test , ,https://b.test',
    });
    expect(c.sessionSecret).toBe(valid.SESSION_SECRET);
    expect(c.trustProxy).toEqual(['172.18.0.0/16', '10.0.0.5']);
    expect(c.allowedOrigins).toEqual(['https://a.test', 'https://b.test']);
    expect(loadConfig(valid).trustProxy).toBe(false);
  });

  it('H3b/H8: timeouts e limites HTTP com defaults seguros, por env e validados entre si', () => {
    expect(loadConfig(valid).http).toMatchObject({
      requestTimeoutMs: 30000,
      headersTimeoutMs: 10000,
      keepAliveTimeoutMs: 125000,
      connectionTimeoutMs: 130000,
      globalRatePerIpPerMin: 300,
    });
    const c = loadConfig({
      ...valid,
      HTTP_REQUEST_TIMEOUT_MS: '60000',
      HTTP_HEADERS_TIMEOUT_MS: '5000',
      GLOBAL_RATE_PER_IP_PER_MIN: '120',
    });
    expect(c.http).toMatchObject({
      requestTimeoutMs: 60000,
      headersTimeoutMs: 5000,
      globalRatePerIpPerMin: 120,
    });
    expect(() => loadConfig({ ...valid, HTTP_HEADERS_TIMEOUT_MS: '40000' })).toThrow(
      /HTTP_HEADERS_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ ...valid, HTTP_KEEPALIVE_TIMEOUT_MS: '130000' })).toThrow(
      /HTTP_KEEPALIVE_TIMEOUT_MS/,
    );
    expect(() => loadConfig({ ...valid, HTTP_REQUEST_TIMEOUT_MS: '10' })).toThrow(ConfigError);
    expect(loadConfig({ ...valid, HTTP_CONNECTION_TIMEOUT_MS: '0' }).http.connectionTimeoutMs).toBe(
      0,
    );
  });

  it('TRUST_PROXY: aceita false, IPv4/IPv6, CIDR e apelidos; rejeita true e lixo', () => {
    const tp = (v: string) => loadConfig({ ...valid, TRUST_PROXY: v }).trustProxy;
    expect(tp('false')).toBe(false);
    expect(tp('')).toBe(false);
    expect(tp('loopback,fd00::/8')).toEqual(['loopback', 'fd00::/8']);
    expect(tp('::1')).toEqual(['::1']);
    for (const bad of ['true', '1', '10.0.0.0/33', '10.0.0.1/', 'abc', '10.0.0.1,,x', '::1/129']) {
      expect(() => tp(bad), bad).toThrow(/TRUST_PROXY/);
    }
  });

  it('rejeita SESSION_SECRET curto sem vazar o valor', () => {
    try {
      loadConfig({ ...valid, SESSION_SECRET: 'curto' });
      expect.unreachable();
    } catch (e) {
      expect((e as ConfigError).message).toContain('SESSION_SECRET');
      expect((e as ConfigError).message).not.toContain('curto');
    }
  });

  it('rejeita o placeholder do .env.example como SESSION_SECRET', () => {
    expect(() =>
      loadConfig({ ...valid, SESSION_SECRET: 'CHANGE_ME_gerar_com_openssl_rand_base64_48' }),
    ).toThrow(/SESSION_SECRET/);
  });

  it('trata string vazia como ausente', () => {
    const c = loadConfig({ ...valid, API_PORT: '', PG_USER: '' });
    expect(c.port).toBe(3000);
    expect(c.postgres.user).toBe('cifrai_app');
  });

  it('falha rapido quando faltam variaveis obrigatorias', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    try {
      loadConfig({});
    } catch (e) {
      const msg = (e as ConfigError).message;
      expect(msg).toContain('PG_PASSWORD');
      expect(msg).toContain('SESSION_SECRET');
    }
  });

  it('falha com porta invalida sem vazar a senha', () => {
    try {
      loadConfig({ ...valid, API_PORT: 'abc' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).message).toContain('API_PORT');
      expect((e as ConfigError).message).not.toContain('p@ss-secreta');
    }
  });
});
