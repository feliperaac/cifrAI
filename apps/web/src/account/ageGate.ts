import { ADULT_AGE, BirthDateSchema, MIN_AGE, ageOn } from '@cifrai/shared';
import type { MessageKey } from '../i18n';

/** Mesmo "hoje" do servidor (UTC): `max` do campo e a checagem de data futura concordam com a API. */
export const todayIso = (now: Date = new Date()): string => now.toISOString().slice(0, 10);

export type AgeBand = 'unknown' | 'invalid' | 'under' | 'minor' | 'adult';

/**
 * Faixa de idade só para mostrar/ocultar a UI. Quem decide é o servidor (403/422): o cliente nunca
 * é a autoridade, então um cliente adulterado só consegue ver menos avisos, não burlar a regra.
 */
export function ageBand(birthDate: string, today: string = todayIso()): AgeBand {
  if (birthDate === '') return 'unknown';
  if (!BirthDateSchema.safeParse(birthDate).success) return 'invalid';
  const age = ageOn(birthDate, today);
  if (age < MIN_AGE) return 'under';
  return age < ADULT_AGE ? 'minor' : 'adult';
}

export interface AgeErrors {
  birthDate?: MessageKey;
  guardian?: MessageKey;
}

export function validateAge(birthDate: string, consent: boolean, today?: string): AgeErrors {
  const band = ageBand(birthDate, today);
  const errors: AgeErrors = {};
  if (band === 'unknown') errors.birthDate = 'account.error.birthRequired';
  else if (band === 'invalid') {
    errors.birthDate =
      birthDate > (today ?? todayIso())
        ? 'account.error.birthFuture'
        : 'account.error.birthInvalid';
  } else if (band === 'under') errors.birthDate = 'account.error.underage';
  else if (band === 'minor' && !consent) errors.guardian = 'account.error.guardianRequired';
  return errors;
}

/** Tira os erros que o novo valor do campo deixou velhos (o servidor segue sendo a autoridade). */
export function withoutAgeErrors<T extends AgeErrors>(errors: T, keys: (keyof AgeErrors)[]): T {
  const next = { ...errors };
  for (const key of keys) delete next[key];
  return next;
}
