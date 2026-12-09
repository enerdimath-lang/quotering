import { createLogger, JobQueue, loadConfig, type AppConfig } from '@quotering/core';
import { createDatabase, createPool } from '@quotering/db';
import { testUrls } from '@quotering/db/testing';
import type pg from 'pg';
import { buildApp, type App } from '../src/app';

export interface TestApp {
  app: App;
  pool: pg.Pool;
  jobs: JobQueue;
  config: AppConfig;
  close: () => Promise<void>;
}

export interface TestAppOptions {
  env?: Record<string, string>;
  /** Replace the pool, for example with one that cannot connect. */
  pool?: pg.Pool;
  /** Register extra routes before the app is ready. */
  configure?: (app: App) => void | Promise<void>;
}

export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const { appUrl } = testUrls();
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: appUrl,
    WEB_ORIGIN: 'http://localhost:5173',
    RATE_LIMIT_PER_MINUTE: '1000',
    ...options.env,
  });
  const logger = createLogger({ name: 'api-test', level: 'silent' });
  const pool = options.pool ?? createPool(appUrl, { max: 4 });
  const jobs = new JobQueue({ connectionString: appUrl, logger, max: 2 });
  await jobs.start();
  const app = await buildApp({ config, logger, pool, db: createDatabase(pool), jobs });
  await options.configure?.(app);
  await app.ready();
  return {
    app,
    pool,
    jobs,
    config,
    close: async () => {
      await app.close();
      await jobs.stop();
      await pool.end().catch(() => undefined);
    },
  };
}
