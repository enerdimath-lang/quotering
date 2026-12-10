import {
  ConfigError,
  createLogger,
  FileMailer,
  JobQueue,
  loadConfig,
  SmtpMailer,
} from '@quotering/core';
import { createDatabase, createPool } from '@quotering/db';
import { buildApp } from './app';
import { loadEnvFile } from './env';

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

  // Without an SMTP server (local development only) emails are written to a folder instead.
  const mailer = config.SMTP_URL
    ? new SmtpMailer(config.SMTP_URL, config.MAIL_FROM)
    : new FileMailer(config.MAIL_OUTBOX_DIR);

  const app = await buildApp({ config, logger, pool, db, jobs, mailer });

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'Shutting down');
    await app.close();
    await jobs.stop();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  // The API still starts if the queue is unavailable; /readyz reports it as not ready.
  await jobs
    .start()
    .catch((error: unknown) => logger.error({ err: error }, 'Job queue unavailable'));
  await app.listen({ host: config.API_HOST, port: config.API_PORT });
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exit(1);
});
