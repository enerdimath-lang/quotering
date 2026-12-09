import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Loads the repository's `.env` for local development. In production the environment is provided
 * by the platform and no file exists, so this does nothing. Existing variables are not overridden.
 */
export function loadEnvFile(): void {
  for (const candidate of [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')]) {
    if (existsSync(candidate)) {
      process.loadEnvFile(candidate);
      return;
    }
  }
}
