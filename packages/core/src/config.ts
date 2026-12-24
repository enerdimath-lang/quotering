import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const postgresUrl = z
  .string()
  .min(1)
  .refine((value) => /^postgres(ql)?:\/\//.test(value), 'must be a postgres:// connection string');

const csv = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  );

/**
 * Loads the repository's `.env` for local development, whether the process was started from the
 * repository root or from its own folder. In production the environment is provided by the
 * platform and no file exists, so this does nothing. Existing variables are not overridden.
 */
export function loadEnvFile(): void {
  for (const candidate of [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')]) {
    if (existsSync(candidate)) {
      process.loadEnvFile(candidate);
      return;
    }
  }
}

/** Every environment variable the API and worker read. Nothing else may read `process.env`. */
export const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  /** Origin of the web app. The only origin allowed by CORS and by the CSRF check. */
  WEB_ORIGIN: z.url().default('http://localhost:5173'),
  /** Extra origins allowed to call the API, comma separated. Usually empty. */
  EXTRA_ALLOWED_ORIGINS: csv,
  /** Application role connection. Must not be a superuser: row-level security depends on it. */
  DATABASE_URL: postgresUrl,
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(200).default(10),
  /** Requests allowed per client per minute before the API answers 429. */
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(300),
  /** Number of proxies in front of the API whose forwarded headers are trusted. 0 for none. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  /** Sign-in, registration and password-reset attempts allowed per client per 5 minutes. */
  AUTH_RATE_LIMIT_PER_5_MIN: z.coerce.number().int().min(1).default(20),
  /** Requests one address may send through a public request form in ten minutes. */
  PUBLIC_FORM_RATE_LIMIT_PER_10_MIN: z.coerce.number().int().min(1).default(10),
  /**
   * The address the telephone provider reaches the API at, for example https://api.example.com.
   * Request signatures are checked against it, so it must match what the provider is given.
   */
  PUBLIC_API_URL: z
    .url()
    .refine((value) => !value.endsWith('/'), 'must not end with a slash')
    .optional(),
  /** Who sends text messages. `mock` reaches nobody and is the default. */
  CHANNEL_PROVIDER: z.enum(['mock', 'twilio']).default('mock'),
  TWILIO_ACCOUNT_SID: z.string().min(1).optional(),
  /** Also verifies the signature on every incoming provider event. */
  TWILIO_AUTH_TOKEN: z.string().min(1).optional(),
  /** WhatsApp needs an approved sender and templates. Off until that is done. */
  WHATSAPP_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /** Who reads customer messages for the assistant. `mock` works by fixed rules and calls nobody. */
  AI_PROVIDER: z.enum(['mock', 'anthropic']).default('mock'),
  ANTHROPIC_API_KEY: z.string().min(1).optional(),
  /** The model used when AI_PROVIDER is anthropic. */
  AI_MODEL: z.string().min(1).default('claude-opus-5-5'),
  /** Google Calendar. All three are needed together, with PUBLIC_API_URL; without them it is off. */
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  /** 32 random bytes as base64. Encrypts stored integration credentials. */
  CREDENTIALS_ENCRYPTION_KEY: z
    .string()
    .refine((value) => Buffer.from(value, 'base64').length === 32, {
      message: 'must be 32 bytes, base64 encoded',
    })
    .optional(),
  /** SMTP connection string, for example smtps://user:pass@smtp.example.com. Required in production. */
  SMTP_URL: z.string().min(1).optional(),
  MAIL_FROM: z.string().min(3).default('QuoteRing <no-reply@localhost>'),
  /** Development only: emails are written to this folder when SMTP_URL is not set. */
  MAIL_OUTBOX_DIR: z.string().min(1).default('./storage/dev-mail'),
  /** Jobber. Both are needed together, with PUBLIC_API_URL and CREDENTIALS_ENCRYPTION_KEY. */
  JOBBER_CLIENT_ID: z.string().min(1).optional(),
  JOBBER_CLIENT_SECRET: z.string().min(1).optional(),
  /** Lets a metrics scraper read /metrics with this token. Without it, /metrics does not exist. */
  METRICS_TOKEN: z.string().min(32).optional(),
  /** Where uploaded photos and videos are kept. `local` is a folder on this machine. */
  FILE_STORAGE: z.enum(['local', 's3']).default('local'),
  FILE_STORAGE_DIR: z.string().min(1).default('./storage/files'),
  /** An S3 bucket, or a service that speaks the same protocol. All are needed for `s3`. */
  S3_ENDPOINT: z.url().optional(),
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(3).max(63).optional(),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  /** 32 random bytes as base64. Signs the short-lived links to uploaded files. */
  FILE_URL_SIGNING_KEY: z
    .string()
    .refine((value) => Buffer.from(value, 'base64').length === 32, {
      message: 'must be 32 bytes, base64 encoded',
    })
    .optional(),
});

export type AppConfig = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * Validates the environment. On failure the error names each variable and what is wrong with it,
 * and never includes a value, so it is safe to print at start-up.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const name = issue.path.join('.') || '(root)';
      const missing = issue.code === 'invalid_type' && env[name] === undefined;
      return missing ? `${name} is required` : `${name} ${issue.message}`;
    });
    throw new ConfigError(problems);
  }
  const config = result.data;
  if (config.NODE_ENV === 'production' && !config.WEB_ORIGIN.startsWith('https://')) {
    throw new ConfigError(['WEB_ORIGIN must use https in production']);
  }
  // Guessing would be wrong either way: with too few, everyone behind a load balancer shares one
  // sign-in limit; with too many, a client can invent its own address.
  if (config.NODE_ENV === 'production' && !env.TRUST_PROXY_HOPS?.trim()) {
    throw new ConfigError([
      'TRUST_PROXY_HOPS is required in production: the number of proxies in front of the API, or 0',
    ]);
  }
  if (config.NODE_ENV === 'production' && !config.SMTP_URL) {
    throw new ConfigError(['SMTP_URL is required in production']);
  }
  if (config.AI_PROVIDER === 'anthropic' && !config.ANTHROPIC_API_KEY) {
    throw new ConfigError(['ANTHROPIC_API_KEY is required when AI_PROVIDER is anthropic']);
  }
  if (config.GOOGLE_CLIENT_ID || config.GOOGLE_CLIENT_SECRET) {
    const missing = [
      config.GOOGLE_CLIENT_ID ? null : 'GOOGLE_CLIENT_ID',
      config.GOOGLE_CLIENT_SECRET ? null : 'GOOGLE_CLIENT_SECRET',
      config.CREDENTIALS_ENCRYPTION_KEY ? null : 'CREDENTIALS_ENCRYPTION_KEY',
      config.PUBLIC_API_URL ? null : 'PUBLIC_API_URL',
    ].filter((name): name is string => name !== null);
    if (missing.length > 0) {
      throw new ConfigError(
        missing.map((name) => `${name} is required to connect Google Calendar`),
      );
    }
  }
  if (config.JOBBER_CLIENT_ID || config.JOBBER_CLIENT_SECRET) {
    const missing = (
      [
        'JOBBER_CLIENT_ID',
        'JOBBER_CLIENT_SECRET',
        'CREDENTIALS_ENCRYPTION_KEY',
        'PUBLIC_API_URL',
      ] as const
    ).filter((name) => !config[name]);
    if (missing.length > 0) {
      throw new ConfigError(missing.map((name) => `${name} is required to connect Jobber`));
    }
  }
  if (config.FILE_STORAGE === 's3') {
    const missing = (
      ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const
    ).filter((name) => !config[name]);
    if (missing.length > 0) {
      throw new ConfigError(missing.map((name) => `${name} is required when FILE_STORAGE is s3`));
    }
  }
  if (config.NODE_ENV === 'production' && !config.FILE_URL_SIGNING_KEY) {
    throw new ConfigError(['FILE_URL_SIGNING_KEY is required in production']);
  }
  if (config.CHANNEL_PROVIDER === 'twilio') {
    const missing = (['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'PUBLIC_API_URL'] as const).filter(
      (name) => !config[name],
    );
    if (missing.length > 0) {
      throw new ConfigError(
        missing.map((name) => `${name} is required when CHANNEL_PROVIDER is twilio`),
      );
    }
  }
  if (
    config.NODE_ENV === 'production' &&
    config.PUBLIC_API_URL &&
    !config.PUBLIC_API_URL.startsWith('https://')
  ) {
    throw new ConfigError(['PUBLIC_API_URL must use https in production']);
  }
  return config;
}

/** The address provider events are signed for. Local development falls back to the API's own port. */
export function publicApiUrl(config: AppConfig): string {
  return config.PUBLIC_API_URL ?? `http://localhost:${config.API_PORT}`;
}

export function allowedOrigins(config: AppConfig): string[] {
  return [...new Set([config.WEB_ORIGIN, ...config.EXTRA_ALLOWED_ORIGINS])];
}
