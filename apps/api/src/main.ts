import { ConfigError, createLogger, JobQueue, loadConfig, loadEnvFile } from '@quotering/core';
import { createDatabase, createPool } from '@quotering/db';
import { buildApp } from './app';

async function main(): Promise<void> {
  loadEnvFile();
  const config = loadConfig();
  const logger = createLogger({
    name: 'api',
    level: config.LOG_LEVEL,
    pretty: config.NODE_ENV === 'development',
  });
  const pool = createPool(config.DATABASE_URL, {
    max: config.DATABASE_POOL_MAX,
    applicationName: 'quotering-api',
  });
  const db = createDatabase(pool);
  const jobs = new JobQueue({ connectionString: config.DATABASE_URL, logger, max: 2 });

  const app = await buildApp({ config, logger, pool, db, jobs });

  // A stuck request or transaction must not hold a deploy: after this the process leaves anyway.
  const SHUTDOWN_DEADLINE_MS = 25_000;
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    setTimeout(() => {
      logger.error({ event: 'process.stop_forced', signal }, 'Shutdown took too long');
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS).unref();
    logger.info({ event: 'process.stopping', signal }, 'Shutting down');
    await app.close();
    await jobs.stop();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // A failure nobody caught leaves the process in an unknown state. Say so in the log, as a line
  // a log store can read, and leave so the supervisor starts a clean one.
  process.on('unhandledRejection', (reason) => {
    logger.fatal({ event: 'process.unhandled_rejection', err: reason }, 'Unhandled rejection');
    process.exit(1);
  });
  process.on('uncaughtException', (error) => {
    logger.fatal({ event: 'process.uncaught_exception', err: error }, 'Uncaught exception');
    process.exit(1);
  });

  // The API still starts if the queue is unavailable; /readyz reports it as not ready.
  await jobs
    .start()
    .catch((error: unknown) =>
      logger.error({ event: 'queue.unavailable', err: error }, 'Job queue unavailable'),
    );
  await app.listen({ host: config.API_HOST, port: config.API_PORT });
}

// No logger exists yet when the configuration is wrong, so this is the one place that prints.
// A ConfigError names variables and never includes a value.
main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exit(1);
});
