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
  loadEnvFile,
} from '@quotering/core';
import { createDatabase, createPool } from '@quotering/db';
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
  const sender = createSender(config, { logger });
  const ai = createAiProvider(config, { logger });
  const integrations = createIntegrations(config, { logger });
  await registerHandlers({
    jobs,
    logger,
    db: createDatabase(pool),
    sender,
    mailer: createMailer(config),
    whatsappEnabled: config.WHATSAPP_ENABLED,
    ai,
    ...createCalendar(config, { logger }),
    ...createFileStorage(config, { logger }),
    crm: integrations.crm,
    integrationKey: integrations.credentialsKey,
    webOrigin: config.WEB_ORIGIN,
    apiUrl: publicApiUrl(config),
  });
  logger.info({ event: 'worker.sender_ready', provider: sender.provider }, 'Message sender ready');
  logger.info({ event: 'worker.assistant_ready', provider: ai.name }, 'Assistant provider ready');
  await registerSchedules(jobs);
  logger.info({ event: 'worker.started' }, 'Worker started');

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ event: 'process.stopping', signal }, 'Shutting down');
    await jobs.stop();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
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
