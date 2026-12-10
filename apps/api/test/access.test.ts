import { describe, expect, it } from 'vitest';
import { access } from '../src/plugins/access';
import { createTestApp } from './helpers';

describe('route access declarations', () => {
  it('refuses to start when an API route does not declare who may call it', async () => {
    await expect(
      createTestApp({
        configure: (app) => {
          app.get('/api/v1/forgotten', async () => ({ secret: true }));
        },
      }),
    ).rejects.toThrow(/does not declare its access/);
  });

  it('refuses a tenant route that has no tenant in its path', async () => {
    await expect(
      createTestApp({
        configure: (app) => {
          app.get(
            '/api/v1/leads',
            { config: { access: access.tenant('leads:read') } },
            async () => [],
          );
        },
      }),
    ).rejects.toThrow(/must contain :tenantId/);
  });

  it('declares an access rule on every registered API route', async () => {
    const seen: Array<{ url: string; kind: string | undefined }> = [];
    const t = await createTestApp({
      configure: (app) => {
        app.addHook('onRoute', (route) => {
          if (route.url.startsWith('/api/'))
            seen.push({ url: route.url, kind: route.config?.access?.kind });
        });
        app.get(
          '/api/v1/t/:tenantId/probe',
          { config: { access: access.tenant('tenant:read') } },
          async () => ({}),
        );
      },
    });
    try {
      expect(seen.every((route) => route.kind !== undefined)).toBe(true);
      const routes = t.app.printRoutes({ commonPrefix: false });
      expect(routes).toContain('auth');
      expect(routes).toContain('platform');
    } finally {
      await t.close();
    }
  });
});
