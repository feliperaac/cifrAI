import { describe, expect, it } from 'vitest';
import { sanitizeIp, sanitizeUserAgent, USER_AGENT_MAX } from './origin.js';

describe('sanitizeUserAgent', () => {
  it('trunca em 200 caracteres sem partir par substituto', () => {
    const ua = sanitizeUserAgent('a'.repeat(150) + '🎸'.repeat(100))!;
    expect(Array.from(ua)).toHaveLength(USER_AGENT_MAX);
    expect(ua.endsWith('🎸')).toBe(true);
  });
  it('remove caracteres de controle e apara', () => {
    expect(sanitizeUserAgent('  Mozilla\r\n/5.0\u0000 ')).toBe('Mozilla/5.0');
  });
  it('ausente, vazio ou nao string vira null', () => {
    expect(sanitizeUserAgent(undefined)).toBeNull();
    expect(sanitizeUserAgent('  \n ')).toBeNull();
    expect(sanitizeUserAgent(['x'])).toBeNull();
  });
});

describe('sanitizeIp', () => {
  it('aceita IPv4 e IPv6 validos; o resto vira null', () => {
    expect(sanitizeIp('203.0.113.9')).toBe('203.0.113.9');
    expect(sanitizeIp('2001:db8::1')).toBe('2001:db8::1');
    expect(sanitizeIp('::ffff:203.0.113.9')).toBe('::ffff:203.0.113.9');
    expect(sanitizeIp('203.0.113.9, 10.0.0.1')).toBeNull();
    expect(sanitizeIp("1.2.3.4'; DROP TABLE users;--")).toBeNull();
    expect(sanitizeIp(undefined)).toBeNull();
  });
});
