import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** Loads `.env` from the repository root when present. Existing variables win. */
export function loadRootEnv(): void {
  const file = resolve(import.meta.dirname, '..', '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set. Copy .env.example to .env and fill it in.`);
    process.exit(1);
  }
  return value;
}
