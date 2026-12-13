import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { loadAdminCliConfig } from '../admin/config.js';
import { createArgon2Hasher } from '../auth/password.js';
import { createPostgresDatabase } from '../db/postgres.js';
import { createPostgresAdminStore } from '../repositories/admin-repository.js';
import { runBootstrap, type BootstrapIo } from './bootstrap.js';

const USAGE =
  'uso: admin-bootstrap --email <e-mail>   (a senha e lida do terminal, nunca por argumento)';

const MESSAGES = {
  invalid_email: 'E-mail invalido.',
  weak_password: 'Senha fraca ou curta demais (minimo 14 caracteres, sem senhas comuns).',
  password_mismatch: 'As senhas nao conferem.',
  not_confirmed: 'Codigo TOTP nao confirmado; nada foi criado.',
  email_taken: 'Ja existe um administrador com esse e-mail.',
} as const;

function terminalIo(): BootstrapIo {
  const ask = (prompt: string, hidden: boolean): Promise<string> =>
    new Promise((resolve) => {
      const out = hidden
        ? new Writable({
            write(_chunk, _enc, cb) {
              cb();
            },
          })
        : process.stdout;
      process.stdout.write(prompt);
      const rl = createInterface({ input: process.stdin, output: out, terminal: true });
      rl.question('', (answer) => {
        rl.close();
        if (hidden) process.stdout.write('\n');
        resolve(answer);
      });
    });
  return {
    readPassword: (p) => ask(p, true),
    readLine: (p) => ask(p, false),
    print: (t) => process.stdout.write(`${t}\n`),
  };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.some((a) => a.startsWith('--password'))) {
    console.error('A senha nao e aceita por argumento. ' + USAGE);
    return 2;
  }
  const i = args.indexOf('--email');
  const email = i >= 0 ? args[i + 1] : undefined;
  if (!email || args.length !== 2) {
    console.error(USAGE);
    return 2;
  }
  if (!process.stdin.isTTY) {
    console.error(
      'Precisa de terminal interativo (docker compose run, sem -T): a senha e lida sem eco.',
    );
    return 2;
  }
  let cfg;
  try {
    cfg = loadAdminCliConfig(process.env);
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
  const db = createPostgresDatabase(cfg.postgres, { applicationName: 'cifrai-admin-cli' });
  try {
    const out = await runBootstrap(email, {
      store: createPostgresAdminStore(db),
      hasher: createArgon2Hasher(),
      totpKey: cfg.totpKey,
      io: terminalIo(),
    });
    if (!out.ok) {
      console.error(MESSAGES[out.reason]);
      return 1;
    }
    return 0;
  } catch (err) {
    // So a classe do erro: nunca a mensagem do banco nem dados do operador.
    console.error(`Falha inesperada (${(err as { code?: string }).code ?? 'sem codigo'}).`);
    return 1;
  } finally {
    await db.close();
  }
}

process.exitCode = await main();
