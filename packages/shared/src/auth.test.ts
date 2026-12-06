import { describe, expect, it } from 'vitest';
import {
  ADULT_AGE,
  BirthDateSchema,
  DEFAULT_USER_TIMEZONE,
  GoogleCompleteRequestSchema,
  GoogleAuthResponseSchema,
  GoogleLoginRequestSchema,
  MIN_AGE,
  ProvidersResponseSchema,
  ageOn,
  LoginRequestSchema,
  PASSWORD_MAX_LENGTH,
  RegisterRequestSchema,
} from './auth.js';

const base = {
  email: '  Aluno@Example.INVALID ',
  password: 'violao-no-colo-123',
  birthDate: '2000-01-31',
};

describe('RegisterRequestSchema', () => {
  it('normaliza o e-mail e aplica os padrões', () => {
    const r = RegisterRequestSchema.parse(base);
    expect(r.email).toBe('aluno@example.invalid');
    expect(r.timezone).toBe(DEFAULT_USER_TIMEZONE);
    expect(r.delivery).toBe('cookie');
    expect(r.displayName).toBeUndefined();
    expect(r.guardianConsent).toBe(false);
  });

  it('exige data de nascimento válida', () => {
    const semData = { email: base.email, password: base.password };
    expect(RegisterRequestSchema.safeParse(semData).success).toBe(false);
    expect(RegisterRequestSchema.safeParse({ ...base, birthDate: '2023-02-29' }).success).toBe(
      false,
    );
    expect(RegisterRequestSchema.safeParse({ ...base, birthDate: '31/01/2000' }).success).toBe(
      false,
    );
  });

  it('displayName vazio vira ausente (string vazia não é persistida como NULL)', () => {
    expect(
      RegisterRequestSchema.parse({ ...base, displayName: '   ' }).displayName,
    ).toBeUndefined();
    expect(RegisterRequestSchema.parse({ ...base, displayName: ' Ana ' }).displayName).toBe('Ana');
  });

  it('rejeita senha curta, longa demais, e-mail inválido e fuso inválido', () => {
    expect(RegisterRequestSchema.safeParse({ ...base, password: 'curta' }).success).toBe(false);
    expect(
      RegisterRequestSchema.safeParse({ ...base, password: 'a'.repeat(PASSWORD_MAX_LENGTH + 1) })
        .success,
    ).toBe(false);
    expect(RegisterRequestSchema.safeParse({ ...base, email: 'sem-arroba' }).success).toBe(false);
    expect(RegisterRequestSchema.safeParse({ ...base, timezone: 'Marte/Olympus' }).success).toBe(
      false,
    );
  });
});

describe('LoginRequestSchema', () => {
  it('não revalida a política de senha, mas limita o tamanho', () => {
    expect(LoginRequestSchema.safeParse({ ...base, password: 'x' }).success).toBe(true);
    expect(LoginRequestSchema.safeParse({ ...base, password: '' }).success).toBe(false);
    expect(
      LoginRequestSchema.safeParse({ ...base, password: 'a'.repeat(PASSWORD_MAX_LENGTH + 1) })
        .success,
    ).toBe(false);
  });
});

describe('ageOn', () => {
  it('conta anos completos, com véspera e dia do aniversário', () => {
    expect(ageOn('2010-06-15', '2023-06-14')).toBe(12);
    expect(ageOn('2010-06-15', '2023-06-15')).toBe(13);
    expect(ageOn('2010-06-15', '2023-06-16')).toBe(13);
    expect(ageOn('2010-06-15', '2010-06-15')).toBe(0);
  });

  it('limites exatos de 13 e 18 anos', () => {
    expect(ageOn('2013-03-10', '2026-03-09')).toBe(MIN_AGE - 1);
    expect(ageOn('2013-03-10', '2026-03-10')).toBe(MIN_AGE);
    expect(ageOn('2008-12-31', '2026-12-30')).toBe(ADULT_AGE - 1);
    expect(ageOn('2008-12-31', '2026-12-31')).toBe(ADULT_AGE);
  });

  it('29/02: em ano não bissexto completa anos em 01/03; em bissexto, em 29/02', () => {
    expect(ageOn('2012-02-29', '2025-02-28')).toBe(12);
    expect(ageOn('2012-02-29', '2025-03-01')).toBe(13);
    expect(ageOn('2012-02-29', '2028-02-28')).toBe(15);
    expect(ageOn('2012-02-29', '2028-02-29')).toBe(16);
  });

  it('data de nascimento futura dá idade negativa e data inválida lança', () => {
    expect(ageOn('2030-01-01', '2026-01-01')).toBeLessThan(0);
    expect(() => ageOn('2023-02-29', '2026-01-01')).toThrow(RangeError);
    expect(() => ageOn('2000-01-01', 'ontem')).toThrow(RangeError);
  });
});

describe('BirthDateSchema', () => {
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

  it('aceita datas reais entre 1900-01-01 e hoje', () => {
    expect(BirthDateSchema.safeParse('1900-01-01').success).toBe(true);
    expect(BirthDateSchema.safeParse('2012-02-29').success).toBe(true);
    expect(BirthDateSchema.safeParse(today).success).toBe(true);
  });

  it('rejeita futura, anterior a 1900, inexistente e formato errado', () => {
    for (const bad of [
      tomorrow,
      '1899-12-31',
      '2023-02-29',
      '2000-13-01',
      '2000-1-1',
      '',
      ' 2000-01-01',
    ]) {
      expect(BirthDateSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('contrato do Google', () => {
  it('login: aplica padrões e limita o credential', () => {
    const r = GoogleLoginRequestSchema.parse({ credential: 'a.b.c' });
    expect(r.delivery).toBe('cookie');
    expect(r.timezone).toBe(DEFAULT_USER_TIMEZONE);
    expect(GoogleLoginRequestSchema.safeParse({ credential: '' }).success).toBe(false);
    expect(GoogleLoginRequestSchema.safeParse({ credential: 'x'.repeat(5000) }).success).toBe(
      false,
    );
  });

  it('complete: guardianConsent padrão false e displayName vazio vira ausente', () => {
    const r = GoogleCompleteRequestSchema.parse({
      signupToken: 't',
      birthDate: '2000-01-01',
      displayName: '  ',
    });
    expect(r.guardianConsent).toBe(false);
    expect(r.displayName).toBeUndefined();
    expect(GoogleCompleteRequestSchema.safeParse({ signupToken: 't' }).success).toBe(false);
  });

  it('resposta é união discriminada e AuthUser não carrega birthDate', () => {
    const signup = {
      status: 'signup_required',
      signupToken: 't',
      profile: { email: 'a@b.co', displayName: null },
    };
    expect(GoogleAuthResponseSchema.safeParse(signup).success).toBe(true);
    expect(GoogleAuthResponseSchema.safeParse({ status: 'outro' }).success).toBe(false);
    const authed = {
      status: 'authenticated',
      expiresAt: '2026-01-01T00:00:00.000Z',
      user: {
        id: '00000000-0000-4000-8000-000000000001',
        email: 'a@b.co',
        displayName: null,
        timezone: 'UTC',
        locale: 'pt-BR',
        leftHanded: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        birthDate: '2000-01-01',
      },
    };
    const parsed = GoogleAuthResponseSchema.parse(authed);
    expect(JSON.stringify(parsed)).not.toContain('birthDate');
  });

  it('providers', () => {
    expect(ProvidersResponseSchema.safeParse({ google: null }).success).toBe(true);
    expect(ProvidersResponseSchema.safeParse({ google: { clientId: 'x' } }).success).toBe(true);
  });
});
