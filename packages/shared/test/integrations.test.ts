import { describe, expect, it } from 'vitest';
import {
  createApiKeyRequestSchema,
  createWebhookRequestSchema,
  integrationConnectionSchema,
  publicApiCreateLeadSchema,
  splitName,
  webhookUrlSchema,
} from '../src/index';

describe('names for customer systems', () => {
  it('splits a name into first and last', () => {
    expect(splitName('Casey Customer')).toEqual({ firstName: 'Casey', lastName: 'Customer' });
    expect(splitName('  Mary  Ann   van Dyke ')).toEqual({
      firstName: 'Mary',
      lastName: 'Ann van Dyke',
    });
    expect(splitName('Prince')).toEqual({ firstName: 'Prince', lastName: '' });
    expect(splitName('   ')).toEqual({ firstName: 'Customer', lastName: '' });
  });
});

describe('webhook addresses', () => {
  it('accept public https hosts only', () => {
    for (const url of ['https://hooks.example.com/in', 'https://a.b.example.org:8443/x?y=1']) {
      expect(webhookUrlSchema.safeParse(url).success, url).toBe(true);
    }
    for (const url of [
      'http://hooks.example.com',
      'https://localhost',
      'https://api.localhost',
      'https://nas.local',
      'https://db.internal',
      'https://10.0.0.1',
      'https://[::1]',
      'https://intranet',
      'https://u:p@hooks.example.com',
      'javascript:alert(1)',
      'not a url',
      `https://example.com/${'x'.repeat(500)}`,
    ]) {
      expect(webhookUrlSchema.safeParse(url).success, url).toBe(false);
    }
  });

  it('need at least one event, each once', () => {
    const url = 'https://hooks.example.com';
    expect(createWebhookRequestSchema.safeParse({ url, events: ['lead.created'] }).success).toBe(
      true,
    );
    expect(createWebhookRequestSchema.safeParse({ url, events: [] }).success).toBe(false);
    expect(
      createWebhookRequestSchema.safeParse({ url, events: ['lead.created', 'lead.created'] })
        .success,
    ).toBe(false);
    expect(createWebhookRequestSchema.safeParse({ url, events: ['user.deleted'] }).success).toBe(
      false,
    );
  });
});

describe('API keys', () => {
  it('need a name and at least one scope', () => {
    expect(
      createApiKeyRequestSchema.safeParse({ name: 'Server', scopes: ['leads:read'] }).success,
    ).toBe(true);
    expect(createApiKeyRequestSchema.safeParse({ name: 'S', scopes: ['leads:read'] }).success).toBe(
      false,
    );
    expect(createApiKeyRequestSchema.safeParse({ name: 'Server', scopes: [] }).success).toBe(false);
    expect(createApiKeyRequestSchema.safeParse({ name: 'Server', scopes: ['admin'] }).success).toBe(
      false,
    );
  });
});

describe('leads through the public API', () => {
  it('need the caller to state consent and a way to reply', () => {
    const base = { name: 'Casey Customer', phone: '+12125550100', consent: true };
    expect(publicApiCreateLeadSchema.safeParse(base).success).toBe(true);
    expect(publicApiCreateLeadSchema.safeParse({ ...base, consent: false }).success).toBe(false);
    expect(publicApiCreateLeadSchema.safeParse({ name: 'Casey', consent: true }).success).toBe(
      false,
    );
    expect(
      publicApiCreateLeadSchema.safeParse({ ...base, phone: null, email: 'casey@example.com' })
        .success,
    ).toBe(true);
  });
});

describe('a connection on screen', () => {
  it('has no field for a credential', () => {
    const keys = Object.keys(integrationConnectionSchema.shape);
    expect(keys.some((key) => /token|secret|password|credential/i.test(key))).toBe(false);
  });
});
