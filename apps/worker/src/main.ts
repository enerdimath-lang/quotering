import {
  ConfigError,
  createLogger,
  createAiProvider,
  createCalendar,
  createFileStorage,
  createIntegrations,
  publicApiUrl,
  createSender,
  createMailer,
  JobQueue,
  loadConfig,
} from '@quotering/core';
import { createDatabase, createPool } from '@quotering/db';
import { loadEnvFile } from './env';
import { registerHandlers, registerSchedules } from './handlers';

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

  const pool = createPool(config.DATABASE_URL, { max: 6, applicationName: 'quotering-worker' });

  await jobs.start();
  const sender = createSender(config);
  const ai = createAiProvider(config);
  const integrations = createIntegrations(config);
  await registerHandlers({
    jobs,
    logger,
    db: createDatabase(pool),
    sender,
    mailer: createMailer(config),
    whatsappEnabled: config.WHATSAPP_ENABLED,
    ai,
    ...createCalendar(config),
    ...createFileStorage(config),
    crm: integrations.crm,
    integrationKey: integrations.credentialsKey,
    webOrigin: config.WEB_ORIGIN,
    apiUrl: publicApiUrl(config),
  });
  logger.info({ provider: sender.provider }, 'Message sender ready');
  logger.info({ provider: ai.name }, 'Assistant provider ready');
  await registerSchedules(jobs);
  logger.info('Worker started');

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'Shutting down');
    await jobs.stop();
    await pool.end();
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
