import {
  PERMISSIONS,
  ROLE_PERMISSIONS,
  roleHasPermission,
  TENANT_ROLES,
  type Permission,
  type TenantRole,
} from '@quotering/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, signUp, type Actor, type TestApp } from './helpers';

let t: TestApp;
let owner: Actor;
const people = {} as Record<TenantRole, Actor & { membershipId?: string }>;

beforeAll(async () => {
  t = await createTestApp();
  owner = await signUp(t);
  people.owner = owner;
  for (const role of ['admin', 'dispatcher', 'technician', 'analyst'] as const) {
    people[role] = await addMember(t, owner, role);
  }
});
afterAll(async () => {
  await t.close();
});

describe('permission matrix', () => {
  it('gives the owner everything and nobody else billing or owner management', () => {
    expect([...ROLE_PERMISSIONS.owner].sort()).toEqual([...PERMISSIONS].sort());
    for (const role of TENANT_ROLES.filter((r) => r !== 'owner')) {
      expect(roleHasPermission(role, 'owners:manage')).toBe(false);
      expect(roleHasPermission(role, 'billing:manage')).toBe(false);
    }
  });

  it('keeps pricing, reports and settings away from technicians', () => {
    for (const permission of [
      'pricing:read',
      'pricing:write',
      'reports:read',
      'leads:read',
      'settings:write',
      'members:read',
    ] as Permission[]) {
      expect(roleHasPermission('technician', permission)).toBe(false);
    }
  });

  it('makes the analyst strictly read-only', () => {
    for (const permission of ROLE_PERMISSIONS.analyst) {
      expect(permission.endsWith(':read')).toBe(true);
    }
  });

  it('does not let a dispatcher see or change pricing settings', () => {
    expect(roleHasPermission('dispatcher', 'pricing:read')).toBe(false);
    expect(roleHasPermission('dispatcher', 'pricing:write')).toBe(false);
  });
});

describe('every tenant route enforces its permission for every role', () => {
  // [description, method, path suffix, permission, body]. Read routes and harmless writes only:
  // destructive routes are covered one by one below.
  const routes: Array<[string, 'GET' | 'PATCH' | 'POST', string, Permission, unknown?]> = [
    ['read the business', 'GET', '', 'tenant:read'],
    ['rename the business', 'PATCH', '', 'tenant:update', { name: 'Renamed Business' }],
    ['list members', 'GET', '/members', 'members:read'],
    ['list invitations', 'GET', '/invitations', 'members:manage'],
    ['read the audit log', 'GET', '/audit-events', 'audit:read'],
  ];

  for (const [label, method, suffix, permission, body] of routes) {
    for (const role of TENANT_ROLES) {
      const allowed = roleHasPermission(role, permission);
      it(`${role} ${allowed ? 'can' : 'cannot'} ${label}`, async () => {
        const response = await call(t, method, `/api/v1/t/${owner.tenantId}${suffix}`, {
          cookie: people[role].cookie,
          body,
        });
        expect(response.statusCode).toBe(allowed ? 200 : 403);
        if (!allowed) expect(response.json().error.code).toBe('forbidden');
      });
    }
  }

  it.each(['dispatcher', 'technician', 'analyst'] as const)(
    '%s cannot invite people',
    async (role) => {
      const response = await call(t, 'POST', `/api/v1/t/${owner.tenantId}/invitations`, {
        cookie: people[role].cookie,
        body: { email: 'friend@example.test', role: 'admin' },
      });
      expect(response.statusCode).toBe(403);
    },
  );

  it('checks permission before validating the body, so a refused caller learns nothing about it', async () => {
    const response = await call(t, 'POST', `/api/v1/t/${owner.tenantId}/invitations`, {
      cookie: people.technician.cookie,
      body: { nonsense: true },
    });
    expect(response.statusCode).toBe(403);
  });
});

describe('team management rules', () => {
  it('an office manager can change a dispatcher but not an owner', async () => {
    const target = await addMember(t, owner, 'dispatcher');
    const ok = await call(
      t,
      'PATCH',
      `/api/v1/t/${owner.tenantId}/members/${target.membershipId}`,
      {
        cookie: people.admin.cookie,
        body: { role: 'technician' },
      },
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.json().role).toBe('technician');

    const members = (
      await call(t, 'GET', `/api/v1/t/${owner.tenantId}/members`, { cookie: owner.cookie })
    ).json();
    const ownerMembership = members.items.find(
      (m: { userId: string }) => m.userId === owner.userId,
    );
    const denied = await call(
      t,
      'PATCH',
      `/api/v1/t/${owner.tenantId}/members/${ownerMembership.id}`,
      {
        cookie: people.admin.cookie,
        body: { role: 'analyst' },
      },
    );
    expect(denied.statusCode).toBe(403);
    const removed = await call(
      t,
      'DELETE',
      `/api/v1/t/${owner.tenantId}/members/${ownerMembership.id}`,
      {
        cookie: people.admin.cookie,
      },
    );
    expect(removed.statusCode).toBe(403);
  });

  it('an office manager cannot grant the owner role, by change or by invitation', async () => {
    const target = await addMember(t, owner, 'dispatcher');
    const promote = await call(
      t,
      'PATCH',
      `/api/v1/t/${owner.tenantId}/members/${target.membershipId}`,
      {
        cookie: people.admin.cookie,
        body: { role: 'owner' },
      },
    );
    expect(promote.statusCode).toBe(403);
    const invite = await call(t, 'POST', `/api/v1/t/${owner.tenantId}/invitations`, {
      cookie: people.admin.cookie,
      body: { email: 'new-owner@example.test', role: 'owner' },
    });
    expect(invite.statusCode).toBe(403);
  });

  it('an owner can make someone else an owner', async () => {
    const target = await addMember(t, owner, 'admin');
    const response = await call(
      t,
      'PATCH',
      `/api/v1/t/${owner.tenantId}/members/${target.membershipId}`,
      {
        cookie: owner.cookie,
        body: { role: 'owner' },
      },
    );
    expect(response.statusCode).toBe(200);
    expect(response.json().role).toBe('owner');
  });

  it('nobody can change or remove themselves, so a business cannot lose its last owner', async () => {
    const members = (
      await call(t, 'GET', `/api/v1/t/${owner.tenantId}/members`, { cookie: owner.cookie })
    ).json();
    const mine = members.items.find((m: { userId: string }) => m.userId === owner.userId);
    for (const [method, body] of [
      ['PATCH', { role: 'analyst' }],
      ['PATCH', { status: 'disabled' }],
      ['DELETE', undefined],
    ] as const) {
      const response = await call(t, method, `/api/v1/t/${owner.tenantId}/members/${mine.id}`, {
        cookie: owner.cookie,
        body,
      });
      expect(response.statusCode).toBe(422);
      expect(response.json().error.code).toBe('rule_violation');
    }
  });

  it('a disabled member loses access at once and regains it when re-enabled', async () => {
    const target = await addMember(t, owner, 'dispatcher');
    const path = `/api/v1/t/${owner.tenantId}`;
    expect((await call(t, 'GET', path, { cookie: target.cookie })).statusCode).toBe(200);

    await call(t, 'PATCH', `${path}/members/${target.membershipId}`, {
      cookie: owner.cookie,
      body: { status: 'disabled' },
    });
    expect((await call(t, 'GET', path, { cookie: target.cookie })).statusCode).toBe(404);
    const me = (await call(t, 'GET', '/api/v1/auth/me', { cookie: target.cookie })).json();
    expect(me.memberships).toHaveLength(0);

    await call(t, 'PATCH', `${path}/members/${target.membershipId}`, {
      cookie: owner.cookie,
      body: { status: 'active' },
    });
    expect((await call(t, 'GET', path, { cookie: target.cookie })).statusCode).toBe(200);
  });

  it('a removed member loses access at once', async () => {
    const target = await addMember(t, owner, 'analyst');
    const path = `/api/v1/t/${owner.tenantId}`;
    const removed = await call(t, 'DELETE', `${path}/members/${target.membershipId}`, {
      cookie: owner.cookie,
    });
    expect(removed.statusCode).toBe(200);
    expect((await call(t, 'GET', path, { cookie: target.cookie })).statusCode).toBe(404);
  });

  it('a role change takes effect on the very next request', async () => {
    const target = await addMember(t, owner, 'analyst');
    const path = `/api/v1/t/${owner.tenantId}`;
    expect((await call(t, 'GET', `${path}/members`, { cookie: target.cookie })).statusCode).toBe(
      403,
    );
    await call(t, 'PATCH', `${path}/members/${target.membershipId}`, {
      cookie: owner.cookie,
      body: { role: 'admin' },
    });
    expect((await call(t, 'GET', `${path}/members`, { cookie: target.cookie })).statusCode).toBe(
      200,
    );
  });

  it('rejects an unknown role and an empty change', async () => {
    const target = await addMember(t, owner, 'analyst');
    const url = `/api/v1/t/${owner.tenantId}/members/${target.membershipId}`;
    expect(
      (await call(t, 'PATCH', url, { cookie: owner.cookie, body: { role: 'superuser' } }))
        .statusCode,
    ).toBe(400);
    expect((await call(t, 'PATCH', url, { cookie: owner.cookie, body: {} })).statusCode).toBe(400);
  });
});
