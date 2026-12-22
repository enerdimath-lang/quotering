import { describe, expect, it } from 'vitest';
import { allowedOrigins, ConfigError, loadConfig, createSender, publicApiUrl } from '../src/index';

const valid = { DATABASE_URL: 'postgres://app:s3cret-value@localhost:5432/quotering' };
const SIGNING_KEY = Buffer.alloc(32, 3).toString('base64');

describe('loadConfig', () => {
  it('applies defaults', () => {
    const config = loadConfig(valid);
    expect(config.API_PORT).toBe(4000);
    expect(config.NODE_ENV).toBe('development');
    expect(config.EXTRA_ALLOWED_ORIGINS).toEqual([]);
  });

  it('names a missing required variable', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    try {
      loadConfig({});
    } catch (error) {
      expect((error as ConfigError).problems).toEqual(['DATABASE_URL is required']);
    }
  });

  it('reports every problem at once and never echoes a value', () => {
    const secret = 'postgres-password-123';
    try {
      loadConfig({ DATABASE_URL: `mysql://root:${secret}@host/db`, API_PORT: 'eighty' });
      expect.unreachable();
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('API_PORT');
      expect(message).not.toContain(secret);
      expect(message).not.toContain('eighty');
    }
  });

  it('requires an https web origin in production', () => {
    expect(() =>
      loadConfig({ ...valid, NODE_ENV: 'production', WEB_ORIGIN: 'http://app.example.com' }),
    ).toThrow(/https/);
    expect(
      loadConfig({
        ...valid,
        NODE_ENV: 'production',
        TRUST_PROXY_HOPS: '1',
        WEB_ORIGIN: 'https://app.example.com',
        SMTP_URL: 'smtps://u:p@smtp.example.com',
        FILE_URL_SIGNING_KEY: SIGNING_KEY,
      }).WEB_ORIGIN,
    ).toBe('https://app.example.com');
  });

  it('requires a mail server in production', () => {
    expect(() =>
      loadConfig({
        ...valid,
        NODE_ENV: 'production',
        TRUST_PROXY_HOPS: '0',
        WEB_ORIGIN: 'https://app.example.com',
      }),
    ).toThrow(/SMTP_URL is required/);
  });

  it('requires the number of proxies to be stated in production, where 0 is an answer', () => {
    const production = {
      ...valid,
      NODE_ENV: 'production',
      WEB_ORIGIN: 'https://app.example.com',
      SMTP_URL: 'smtps://u:p@smtp.example.com',
      FILE_URL_SIGNING_KEY: SIGNING_KEY,
    };
    expect(() => loadConfig(production)).toThrow(/TRUST_PROXY_HOPS is required in production/);
    expect(() => loadConfig({ ...production, TRUST_PROXY_HOPS: ' ' })).toThrow(/TRUST_PROXY_HOPS/);
    expect(loadConfig({ ...production, TRUST_PROXY_HOPS: '0' }).TRUST_PROXY_HOPS).toBe(0);
    expect(loadConfig(valid).TRUST_PROXY_HOPS).toBe(0);
  });

  it('requires a key for file links in production, of the right length', () => {
    const production = {
      ...valid,
      NODE_ENV: 'production',
      TRUST_PROXY_HOPS: '1',
      WEB_ORIGIN: 'https://app.example.com',
      SMTP_URL: 'smtps://u:p@smtp.example.com',
    };
    expect(() => loadConfig(production)).toThrow(/FILE_URL_SIGNING_KEY is required/);
    expect(() =>
      loadConfig({ ...production, FILE_URL_SIGNING_KEY: Buffer.alloc(16).toString('base64') }),
    ).toThrow(/FILE_URL_SIGNING_KEY/);
    expect(loadConfig({ ...production, FILE_URL_SIGNING_KEY: SIGNING_KEY }).FILE_STORAGE).toBe(
      'local',
    );
    expect(() => loadConfig({ ...valid, FILE_STORAGE: 's3' })).toThrow(
      /S3_ENDPOINT is required[\s\S]*S3_BUCKET is required/,
    );
  });

  it('sends no real messages unless a provider is fully configured', () => {
    const config = loadConfig(valid);
    expect(config.CHANNEL_PROVIDER).toBe('mock');
    expect(config.WHATSAPP_ENABLED).toBe(false);
    expect(createSender(config).provider).toBe('mock');
    expect(publicApiUrl(config)).toBe(`http://localhost:${config.API_PORT}`);

    expect(() => loadConfig({ ...valid, CHANNEL_PROVIDER: 'twilio' })).toThrow(
      /TWILIO_ACCOUNT_SID is required[\s\S]*TWILIO_AUTH_TOKEN is required[\s\S]*PUBLIC_API_URL is required/,
    );
    const live = loadConfig({
      ...valid,
      CHANNEL_PROVIDER: 'twilio',
      TWILIO_ACCOUNT_SID: 'ACexample',
      TWILIO_AUTH_TOKEN: 'example-token',
      PUBLIC_API_URL: 'https://api.example.com',
      WHATSAPP_ENABLED: 'true',
    });
    expect(createSender(live).provider).toBe('twilio');
    expect(live.WHATSAPP_ENABLED).toBe(true);
    expect(publicApiUrl(live)).toBe('https://api.example.com');
  });

  it('refuses a public API address with a trailing slash, or without https in production', () => {
    expect(() => loadConfig({ ...valid, PUBLIC_API_URL: 'https://api.example.com/' })).toThrow(
      /PUBLIC_API_URL/,
    );
    expect(() =>
      loadConfig({
        ...valid,
        NODE_ENV: 'production',
        WEB_ORIGIN: 'https://app.example.com',
        SMTP_URL: 'smtps://u:p@smtp.example.com',
        FILE_URL_SIGNING_KEY: SIGNING_KEY,
        TRUST_PROXY_HOPS: '1',
        PUBLIC_API_URL: 'http://api.example.com',
      }),
    ).toThrow(/PUBLIC_API_URL must use https/);
  });

  it('builds the origin allowlist without duplicates', () => {
    const config = loadConfig({
      ...valid,
      WEB_ORIGIN: 'http://localhost:5173',
      EXTRA_ALLOWED_ORIGINS: 'http://localhost:5173, https://admin.example.com ,',
    });
    expect(allowedOrigins(config)).toEqual(['http://localhost:5173', 'https://admin.example.com']);
  });
});
