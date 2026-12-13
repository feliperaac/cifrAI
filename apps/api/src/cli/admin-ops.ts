import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import type { DeletionHmacKey } from '../account/executor.js';
import { loadAdminCliConfig, loadBackofficeDbConfig, loadOpsDbConfig } from '../admin/config.js';
import { createArgon2Hasher } from '../auth/password.js';
import { createPostgresDatabase } from '../db/postgres.js';
import { createPostgresAdminOpsStore } from '../repositories/admin-ops-repository.js';
import { createPostgresAdminStore } from '../repositories/admin-repository.js';
import type { BootstrapIo } from './bootstrap.js';
import { loadDeletionKeys } from './deletion-keys.js';
import { reapplyDeletions, runResetTotp, runVerifyAudit } from './ops.js';

const USAGE = [
  'uso: admin-ops <comando>',
  '  verify-audit                      verifica a cadeia de hash da auditoria (exit 0 integra, 1 quebrada)',
  '  reset-totp --email <e-mail>       novo TOTP + codigos de recuperacao (terminal interativo)',
  '  reapply-deletions                 reaplica exclusoes do ledger apos restore de backup',
].join('\n');

const RESET_MESSAGES = {
  not_found: 'Administrador nao encontrado.',
  not_active: 'Conta de administrador nao ativada ou desativada.',
  not_confirmed: 'Codigo TOTP nao confirmado; nada foi alterado.',
  refused: 'O banco recusou a operacao.',
} as const;

function terminalIo(): BootstrapIo {
  const ask = (prompt: string): Promise<string> =>
    new Promise((resolve) => {
      process.stdout.write(prompt);
      const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
      rl.question('', (answer) => {
        rl.close();
        resolve(answer);
      });
    });
  return {
    readPassword: (p) => {
      const out = new Writable({ write: (_c, _e, cb) => cb() });
      return new Promise((resolve) => {
        process.stdout.write(p);
        const rl = createInterface({ input: process.stdin, output: out, terminal: true });
        rl.question('', (a) => {
          rl.close();
          process.stdout.write('\n');
          resolve(a);
        });
      });
    },
    readLine: ask,
    print: (t) => process.stdout.write(`${t}\n`),
  };
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd !== 'verify-audit' && cmd !== 'reset-totp' && cmd !== 'reapply-deletions') {
    console.error(USAGE);
    return 2;
  }
  let email: string | undefined;
  if (cmd === 'reset-totp') {
    if (rest.length !== 2 || rest[0] !== '--email' || !rest[1]) {
      console.error(USAGE);
      return 2;
    }
    email = rest[1];
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error(
        'Precisa de terminal interativo (docker compose exec -it): o segredo so e mostrado no terminal.',
      );
      return 2;
    }
  } else if (rest.length > 0) {
    console.error(USAGE);
    return 2;
  }

  let totpKey: Buffer | undefined;
  let opsPg;
  let boPg;
  let deletionKeys: DeletionHmacKey[] = [];
  try {
    if (cmd === 'reset-totp') {
      const cfg = loadAdminCliConfig(process.env);
      totpKey = cfg.totpKey;
      opsPg = cfg.ops;
      boPg = loadBackofficeDbConfig(process.env);
    } else {
      opsPg = loadOpsDbConfig(process.env);
      if (cmd === 'reapply-deletions') boPg = loadBackofficeDbConfig(process.env);
    }
    if (cmd === 'reapply-deletions') deletionKeys = loadDeletionKeys(process.env);
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }

  // ops: as 6 funcoes so-CLI. backoffice (so leitura): lookup de admin e lista de usuarios; nunca executa as funcoes so-CLI.
  const opsDb = createPostgresDatabase(opsPg, { applicationName: 'cifrai-admin-ops' });
  const boDb = boPg
    ? createPostgresDatabase(boPg, { applicationName: 'cifrai-admin-ops-read' })
    : undefined;
  const ops = createPostgresAdminOpsStore(opsDb, boDb);
  const io = terminalIo();
  try {
    if (cmd === 'verify-audit') return await runVerifyAudit(ops, io);
    if (cmd === 'reset-totp' && email && totpKey) {
      const out = await runResetTotp(email, {
        admin: createPostgresAdminStore(boDb as typeof opsDb),
        ops,
        hasher: createArgon2Hasher(),
        totpKey,
        io,
      });
      if (!out.ok) {
        console.error(RESET_MESSAGES[out.reason]);
        return 1;
      }
      return 0;
    }
    const s = await reapplyDeletions(ops, deletionKeys);
    io.print(
      `reapply-deletions: ${s.scanned} usuarios verificados, ${s.reapplied} exclusoes reaplicadas, ${s.denied} recusadas, ${s.failed} falhas (chaves: ${deletionKeys.length})`,
    );
    if (s.keyMismatchVersions.length > 0) {
      console.error(
        `ERRO key_mismatch: o banco recusou a chave HMAC das versoes [${s.keyMismatchVersions.join(', ')}] (difere da impressao digital registrada). Configuracao errada: corrija DELETION_HMAC_KEY*/versao e rode de novo; nada foi reaplicado para essas versoes.`,
      );
      return 2;
    }
    return s.failed > 0 ? 1 : 0;
  } catch (err) {
    console.error(`Falha inesperada (${(err as { code?: string }).code ?? 'sem codigo'}).`);
    return 1;
  } finally {
    await opsDb.close();
    await boDb?.close();
  }
}

process.exitCode = await main();
