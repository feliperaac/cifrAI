import { buildApp } from './app.js';
import { ConfigError, loadConfig } from './config.js';
import { ContentLoadError, loadContentCatalog, DEFAULT_CONTENT_DIR } from './content/catalog.js';
import { BACKOFFICE_DB_USER } from './admin/config.js';
import { createPostgresAdminStore } from './repositories/admin-repository.js';
import { AccountDeletionExecutor } from './account/executor.js';
import { createPostgresDatabase } from './db/postgres.js';
import { createPostgresDeletionExecutionStore } from './repositories/account-repository.js';
import {
  createPostgresJobLock,
  createPostgresLogPurger,
} from './repositories/scheduler-repository.js';
import { deletionsJob, purgeJob } from './scheduler/jobs.js';
import { Scheduler } from './scheduler/scheduler.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(JSON.stringify({ level: 'fatal', msg: err.message }));
      process.exit(1);
    }
    throw err;
  }

  let catalog;
  try {
    catalog = loadContentCatalog(config.contentDir ?? DEFAULT_CONTENT_DIR, config.contentExtraDirs);
  } catch (err) {
    if (err instanceof ContentLoadError) {
      console.error(JSON.stringify({ level: 'fatal', msg: err.message }));
      process.exit(1);
    }
    throw err;
  }

  const db = createPostgresDatabase(config.postgres);
  // Pool PROPRIO do papel cifrai_backoffice, so se o admin estiver ligado (nunca reaproveita o pool do cifrai_app).
  const adminDb = config.admin
    ? createPostgresDatabase(config.admin.postgres, { applicationName: 'cifrai-admin' })
    : undefined;
  // Pool do agendador (A1): independe do admin; com admin ligado reaproveita o pool do back-office (mesma credencial).
  const schedulerDb = config.scheduler
    ? (adminDb ??
      createPostgresDatabase(config.scheduler.postgres, { applicationName: 'cifrai-scheduler' }))
    : undefined;
  const app = await buildApp({
    config,
    db,
    catalog,
    ...(config.admin && adminDb
      ? { admin: { config: config.admin, store: createPostgresAdminStore(adminDb) } }
      : {}),
  });
  if (config.admin && adminDb) {
    app.log.info({ origin: config.admin.origin }, 'admin plugin enabled');
  }
  const roleCheckDb = adminDb ?? schedulerDb;
  if (roleCheckDb) {
    // Defesa em profundidade: o pool do admin/agendador tem de ser o papel do back-office. Banco fora na partida: so avisa.
    try {
      const who = await createPostgresAdminStore(roleCheckDb).currentUser();
      if (who !== BACKOFFICE_DB_USER) {
        console.error(
          JSON.stringify({ level: 'fatal', msg: 'admin pool is not the back-office role' }),
        );
        process.exit(1);
      }
    } catch (err) {
      app.log.warn(
        { code: (err as { code?: unknown }).code },
        'admin role check skipped (db unavailable)',
      );
    }
  }
  app.log.info({ contentVersion: catalog.version }, 'content loaded');

  // Agendador (F1-26.6f/A1): independe do admin; ligado por padrao em producao. UMA replica (lock advisory evita execucao dupla).
  if (!config.scheduler) {
    app.log.warn(
      'scheduler disabled: account deletions and log purge only run if an external executor does',
    );
  }
  const scheduler =
    config.scheduler && schedulerDb
      ? new Scheduler(
          [
            deletionsJob(
              new AccountDeletionExecutor(
                createPostgresDeletionExecutionStore(schedulerDb),
                config.scheduler.deletionHmac,
                app.log,
              ),
              config.scheduler.deletionsIntervalMs,
            ),
            purgeJob(createPostgresLogPurger(schedulerDb), config.scheduler.purgeIntervalMs),
          ],
          createPostgresJobLock(schedulerDb),
          app.log,
        )
      : undefined;

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      await scheduler?.stop();
      await app.close();
      await db.close();
      await adminDb?.close();
      if (schedulerDb && schedulerDb !== adminDb) await schedulerDb.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: config.host, port: config.port });
  scheduler?.start();
}

main().catch((err: unknown) => {
  console.error(
    JSON.stringify({
      level: 'fatal',
      msg: 'startup failed',
      error: String((err as Error)?.message).split('\n')[0],
    }),
  );
  process.exit(1);
});
