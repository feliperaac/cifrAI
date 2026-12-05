import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './config.js';

const valid = {
  ORACLE_SERVICE: 'ORCL',
  ORACLE_PASSWORD: 'p@ss-secreta',
  SESSION_SECRET: 'segredo-de-teste-com-mais-de-32-caracteres',
};

describe('loadConfig', () => {
  it('aplica defaults e monta connectString', () => {
    const c = loadConfig(valid);
    expect(c.port).toBe(3000);
    expect(c.oracle.user).toBe('CIFRAI_APP');
    expect(c.oracle.connectString).toBe('host.docker.internal:1521/ORCL');
    expect(c.nodeEnv).toBe('production');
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
    expect(c.oracle.schema).toBe('CIFRAI_MIG');
    expect(loadConfig(valid).trustProxy).toBe(false);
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
    const c = loadConfig({ ...valid, API_PORT: '', ORACLE_USER: '' });
    expect(c.port).toBe(3000);
    expect(c.oracle.user).toBe('CIFRAI_APP');
  });

  it('falha rapido quando faltam variaveis obrigatorias', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    try {
      loadConfig({});
    } catch (e) {
      const msg = (e as ConfigError).message;
      expect(msg).toContain('ORACLE_SERVICE');
      expect(msg).toContain('ORACLE_PASSWORD');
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
