import { describe, expect, it } from 'vitest';
import { allowedOrigins, ConfigError, loadConfig } from '../src/index';

const valid = { DATABASE_URL: 'postgres://app:s3cret-value@localhost:5432/quotering' };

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
        WEB_ORIGIN: 'https://app.example.com',
        SMTP_URL: 'smtps://u:p@smtp.example.com',
      }).WEB_ORIGIN,
    ).toBe('https://app.example.com');
  });

  it('requires a mail server in production', () => {
    expect(() =>
      loadConfig({ ...valid, NODE_ENV: 'production', WEB_ORIGIN: 'https://app.example.com' }),
    ).toThrow(/SMTP_URL is required/);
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
