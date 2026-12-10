import { platform, createLogger, MemoryMailer } from '@quotering/core';
import { createDatabase } from '@quotering/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, signUp, type Actor, type TestApp } from './helpers';
import { auditActions, makePlatformAdmin } from './support';

let t: TestApp;
let admin: Actor;

beforeAll(async () => {
  t = await createTestApp();
  admin = await signUp(t, { businessName: 'Platform Operator Co' });
  await makePlatformAdmin(admin.userId);
});
afterAll(async () => {
  await t.close();
});

const routes: Array<['GET' | 'POST', string, unknown?]> = [
  ['GET', '/api/v1/platform/tenants'],
  ['GET', '/api/v1/platform/users'],
  [
    'POST',
    '/api/v1/platform/tenants/01930000-0000-7000-8000-000000000000/suspend',
    { reason: 'testing' },
  ],
  ['POST', '/api/v1/platform/tenants/01930000-0000-7000-8000-000000000000/reactivate'],
  ['POST', '/api/v1/platform/users/01930000-0000-7000-8000-000000000000/disable'],
  ['POST', '/api/v1/platform/users/01930000-0000-7000-8000-000000000000/enable'],
];

describe('platform console access', () => {
  it.each(routes)(
    '%s %s is refused without a session and for a business owner',
    async (method, url, body) => {
      expect((await call(t, method, url, { body })).statusCode).toBe(401);
      const owner = await signUp(t);
      const response = await call(t, method, url, { cookie: owner.cookie, body });
      expect(response.statusCode).toBe(403);
    },
  );

  it('does not treat a client-supplied flag as the platform role', async () => {
    const owner = await signUp(t);
    const response = await call(t, 'GET', '/api/v1/platform/tenants?isPlatformAdmin=true', {
      cookie: owner.cookie,
      headers: { 'x-platform-admin': 'true' },
    });
    expect(response.statusCode).toBe(403);
  });

  it('reads the role from the database on every request', async () => {
    const owner = await signUp(t);
    expect(
      (await call(t, 'GET', '/api/v1/platform/tenants', { cookie: owner.cookie })).statusCode,
    ).toBe(403);
    await makePlatformAdmin(owner.userId);
    expect(
      (await call(t, 'GET', '/api/v1/platform/tenants', { cookie: owner.cookie })).statusCode,
    ).toBe(200);
  });

  it('does not give a platform administrator a way into a business they do not belong to', async () => {
    const owner = await signUp(t);
    const response = await call(t, 'GET', `/api/v1/t/${owner.tenantId}/members`, {
      cookie: admin.cookie,
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('tenant administration', () => {
  it('finds businesses by name and pages through them', async () => {
    const marker = `zeta${Math.random().toString(36).slice(2, 8)}`;
    for (let i = 0; i < 3; i += 1) await signUp(t, { businessName: `${marker} Plumbing ${i}` });

    const first = (
      await call(t, 'GET', `/api/v1/platform/tenants?q=${marker.toUpperCase()}&limit=2`, {
        cookie: admin.cookie,
      })
    ).json();
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = (
      await call(
        t,
        'GET',
        `/api/v1/platform/tenants?q=${marker}&limit=2&cursor=${encodeURIComponent(first.nextCursor)}`,
        { cookie: admin.cookie },
      )
    ).json();
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    const names = [...first.items, ...second.items].map((i: { name: string }) => i.name).sort();
    expect(names).toEqual([0, 1, 2].map((i) => `${marker} Plumbing ${i}`));
    expect(first.items[0]).toMatchObject({
      status: 'active',
      memberCount: 1,
      suspendedReason: null,
    });
  });

  it('treats search text as text, not as a pattern or as SQL', async () => {
    const all = await call(t, 'GET', `/api/v1/platform/tenants?q=${encodeURIComponent('%')}`, {
      cookie: admin.cookie,
    });
    expect(all.json().items).toHaveLength(0);
    const injected = await call(
      t,
      'GET',
      `/api/v1/platform/tenants?q=${encodeURIComponent("' or 1=1 --")}`,
      { cookie: admin.cookie },
    );
    expect(injected.statusCode).toBe(200);
    expect(injected.json().items).toHaveLength(0);
  });

  it('rejects a tampered cursor', async () => {
    const response = await call(t, 'GET', '/api/v1/platform/tenants?cursor=not-a-cursor', {
      cookie: admin.cookie,
    });
    expect(response.statusCode).toBe(400);
  });

  it('suspends a business: its people are locked out of it until it is reactivated', async () => {
    const owner = await signUp(t);
    const member = await addMember(t, owner, 'dispatcher');
    const suspend = await call(t, 'POST', `/api/v1/platform/tenants/${owner.tenantId}/suspend`, {
      cookie: admin.cookie,
      body: { reason: 'Payment overdue' },
    });
    expect(suspend.statusCode).toBe(200);

    for (const person of [owner, member]) {
      const blocked = await call(t, 'GET', `/api/v1/t/${owner.tenantId}`, {
        cookie: person.cookie,
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error.message).toContain('suspended');
    }
    // They can still sign in and see why.
    const me = (await call(t, 'GET', '/api/v1/auth/me', { cookie: owner.cookie })).json();
    expect(me.memberships[0].tenantStatus).toBe('suspended');

    await call(t, 'POST', `/api/v1/platform/tenants/${owner.tenantId}/reactivate`, {
      cookie: admin.cookie,
    });
    expect(
      (await call(t, 'GET', `/api/v1/t/${owner.tenantId}`, { cookie: owner.cookie })).statusCode,
    ).toBe(200);

    expect(await auditActions({ tenantId: owner.tenantId })).toEqual(
      expect.arrayContaining(['platform.tenant_suspended', 'platform.tenant_reactivated']),
    );
  });

  it('requires a reason to suspend and reports an unknown business as not found', async () => {
    const owner = await signUp(t);
    const noReason = await call(t, 'POST', `/api/v1/platform/tenants/${owner.tenantId}/suspend`, {
      cookie: admin.cookie,
      body: {},
    });
    expect(noReason.statusCode).toBe(400);
    const missing = await call(
      t,
      'POST',
      '/api/v1/platform/tenants/01930000-0000-7000-8000-000000000000/suspend',
      {
        cookie: admin.cookie,
        body: { reason: 'testing' },
      },
    );
    expect(missing.statusCode).toBe(404);
  });
});

describe('user administration', () => {
  it('lists users without any credential fields', async () => {
    const owner = await signUp(t);
    const response = await call(
      t,
      'GET',
      `/api/v1/platform/users?q=${encodeURIComponent(owner.email)}`,
      { cookie: admin.cookie },
    );
    expect(response.json().items).toEqual([
      expect.objectContaining({
        email: owner.email,
        status: 'active',
        isPlatformAdmin: false,
        tenantCount: 1,
      }),
    ]);
    expect(response.body).not.toMatch(/password|hash|token/i);
  });

  it('disables a user: they are signed out everywhere and cannot sign in until re-enabled', async () => {
    const owner = await signUp(t);
    const disable = await call(t, 'POST', `/api/v1/platform/users/${owner.userId}/disable`, {
      cookie: admin.cookie,
    });
    expect(disable.statusCode).toBe(200);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: owner.cookie })).statusCode).toBe(
      401,
    );
    const login = { email: owner.email, password: owner.password };
    expect((await call(t, 'POST', '/api/v1/auth/login', { body: login })).statusCode).toBe(401);

    await call(t, 'POST', `/api/v1/platform/users/${owner.userId}/enable`, {
      cookie: admin.cookie,
    });
    expect((await call(t, 'POST', '/api/v1/auth/login', { body: login })).statusCode).toBe(200);
    expect(await auditActions({ actorUserId: admin.userId })).toEqual(
      expect.arrayContaining(['platform.user_disabled', 'platform.user_enabled']),
    );
  });

  it('does not let an administrator disable their own account', async () => {
    const response = await call(t, 'POST', `/api/v1/platform/users/${admin.userId}/disable`, {
      cookie: admin.cookie,
    });
    expect(response.statusCode).toBe(422);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: admin.cookie })).statusCode).toBe(
      200,
    );
  });
});

describe('granting the platform role', () => {
  it('is possible from the command-line service and is audited', async () => {
    const owner = await signUp(t);
    const deps = {
      db: createDatabase(t.pool),
      mailer: new MemoryMailer(),
      logger: createLogger({ name: 'test', level: 'silent' }),
      webOrigin: 'http://localhost:5173',
    };
    expect(await platform.setPlatformAdmin(deps, `  ${owner.email.toUpperCase()} `, true)).toBe(
      true,
    );
    expect(
      (await call(t, 'GET', '/api/v1/platform/users', { cookie: owner.cookie })).statusCode,
    ).toBe(200);
    expect(await platform.setPlatformAdmin(deps, 'nobody@example.test', true)).toBe(false);
    expect(await platform.setPlatformAdmin(deps, owner.email, false)).toBe(true);
    expect(
      (await call(t, 'GET', '/api/v1/platform/users', { cookie: owner.cookie })).statusCode,
    ).toBe(403);
  });

  it('has no HTTP route', () => {
    const routes = t.app.printRoutes({ commonPrefix: false });
    expect(routes).not.toMatch(/admin/i);
  });
});
