import { ConfigError, createLogger, JobQueue, loadConfig } from '@quotering/core';
import { loadEnvFile } from './env';
import { registerHandlers } from './handlers';

async function main(): Promise<void> {
  loadEnvFile();
  const config = loadConfig();
  const logger = createLogger({
    name: 'worker',
    level: config.LOG_LEVEL,
    pretty: config.NODE_ENV === 'development',
  });
  const jobs = new JobQueue({
    connectionString: config.DATABASE_URL,
    logger,
    supervise: true,
    max: 6,
  });

  await jobs.start();
  await registerHandlers({ jobs, logger });
  logger.info('Worker started');

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'Shutting down');
    await jobs.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exit(1);
});
