import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const envFile = resolve(import.meta.dirname, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

/**
 * Environment for integration tests. Tests always run against the test database: the normal
 * connection variables are replaced with the TEST_ ones so no code path can reach development data.
 */
export function testEnv(): Record<string, string> {
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    WEB_ORIGIN: 'http://localhost:5173',
  };
  if (process.env.TEST_DATABASE_URL) env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  if (process.env.TEST_DATABASE_ADMIN_URL) {
    env.DATABASE_ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL;
  }
  return env;
}
