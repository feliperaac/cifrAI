import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { generateRecoveryCodes, hashRecoveryCode } from '../admin/recovery.js';
import { sealSecret } from '../admin/seal.js';
import { base32Encode, generateTotpSecret, otpauthUri, verifyTotp } from '../admin/totp.js';
import { AdminEmailTakenError, type AdminStore } from '../admin/types.js';
import { checkPasswordPolicy, type PasswordHasher } from '../auth/password.js';

export const ADMIN_PASSWORD_MIN_LENGTH = 14;
export const MAX_CONFIRM_ATTEMPTS = 3;

/** E/S injetada: o programa real usa o terminal (senha sem eco); o teste usa um roteiro. */
export interface BootstrapIo {
  /** Lida sem eco; nunca vem de argv nem de variavel de ambiente. */
  readPassword(prompt: string): Promise<string>;
  readLine(prompt: string): Promise<string>;
  /** stdout. Os segredos so passam por aqui, uma vez; nada vai para o logger. */
  print(text: string): void;
}

export interface BootstrapDeps {
  store: AdminStore;
  hasher: PasswordHasher;
  totpKey: Buffer;
  io: BootstrapIo;
  now?: () => number;
}

const emailSchema = z.string().trim().toLowerCase().min(3).max(254).pipe(z.email());

export type BootstrapOutcome =
  | { ok: true; adminId: string }
  | {
      ok: false;
      reason:
        'invalid_email' | 'weak_password' | 'password_mismatch' | 'not_confirmed' | 'email_taken';
    };

/**
 * Cria o primeiro admin: senha (2x, sem eco) -> segredo TOTP mostrado -> o operador digita um codigo valido ->
 * so entao cria a conta e a ativa com segredo cifrado e 10 recovery codes (hash). Nenhuma rota HTTP faz isso.
 * A conta so e criada DEPOIS da confirmacao: falhar aqui nao deixa conta inativa para tras.
 */
export async function runBootstrap(email: string, deps: BootstrapDeps): Promise<BootstrapOutcome> {
  const { store, hasher, io } = deps;
  const now = deps.now ?? Date.now;
  const parsed = emailSchema.safeParse(email);
  if (!parsed.success) return { ok: false, reason: 'invalid_email' };
  const adminEmail = parsed.data;

  const password = await io.readPassword('Senha do administrador (min. 14 caracteres): ');
  if (
    password.length < ADMIN_PASSWORD_MIN_LENGTH ||
    checkPasswordPolicy(password, adminEmail) !== null
  ) {
    return { ok: false, reason: 'weak_password' };
  }
  if (password !== (await io.readPassword('Repita a senha: '))) {
    return { ok: false, reason: 'password_mismatch' };
  }

  const secret = generateTotpSecret();
  io.print(
    [
      '',
      'Cadastre no app autenticador (aparece UMA vez; nao fica em log):',
      `  otpauth: ${otpauthUri(secret, adminEmail)}`,
      `  chave:   ${base32Encode(secret)}`,
      '',
    ].join('\n'),
  );
  let confirmed = false;
  for (let i = 0; i < MAX_CONFIRM_ATTEMPTS && !confirmed; i += 1) {
    const code = (await io.readLine('Codigo de 6 digitos do app: ')).trim();
    confirmed = verifyTotp(secret, code, now()) !== null;
  }
  if (!confirmed) return { ok: false, reason: 'not_confirmed' };

  const requestId = `cli-${randomUUID()}`;
  let adminId: string;
  try {
    adminId = await store.createAccount(adminEmail, await hasher.hash(password), requestId);
  } catch (err) {
    if (err instanceof AdminEmailTakenError) return { ok: false, reason: 'email_taken' };
    throw err;
  }
  const codes = generateRecoveryCodes();
  const hashes = await Promise.all(codes.map((c) => hashRecoveryCode(hasher, c)));
  const activated = await store.activateAccount(
    adminId,
    sealSecret(deps.totpKey, secret, adminId),
    hashes,
    requestId,
  );
  if (!activated) throw new Error('admin account activation failed');
  io.print(
    [
      'Administrador ativado. Codigos de recuperacao (uso unico; guarde fora do servidor, nao serao exibidos de novo):',
      ...codes.map((c) => `  ${c}`),
      '',
    ].join('\n'),
  );
  return { ok: true, adminId };
}
