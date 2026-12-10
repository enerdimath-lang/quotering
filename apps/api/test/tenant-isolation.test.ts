import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, signUp, type Actor, type TestApp } from './helpers';

let t: TestApp;
let a: Actor;
let b: Actor;
let bMember: Actor & { membershipId: string };
let bInvitationId: string;

beforeAll(async () => {
  t = await createTestApp();
  a = await signUp(t, { businessName: 'Alpha Heating' });
  b = await signUp(t, { businessName: 'Bravo Roofing' });
  bMember = await addMember(t, b, 'dispatcher');
  const invite = await call(t, 'POST', `/api/v1/t/${b.tenantId}/invitations`, {
    cookie: b.cookie,
    body: { email: 'pending@example.test', role: 'technician' },
  });
  bInvitationId = invite.json().id;
});
afterAll(async () => {
  await t.close();
});

describe('a user of business A cannot reach business B', () => {
  const routes: Array<
    [string, 'GET' | 'PATCH' | 'POST' | 'DELETE', (id: string) => string, unknown?]
  > = [
    ['read the business', 'GET', (id) => `/api/v1/t/${id}`],
    ['rename the business', 'PATCH', (id) => `/api/v1/t/${id}`, { name: 'Owned by A' }],
    ['list members', 'GET', (id) => `/api/v1/t/${id}/members`],
    ['list invitations', 'GET', (id) => `/api/v1/t/${id}/invitations`],
    [
      'invite someone',
      'POST',
      (id) => `/api/v1/t/${id}/invitations`,
      { email: 'spy@example.test', role: 'admin' },
    ],
    ['read the audit log', 'GET', (id) => `/api/v1/t/${id}/audit-events`],
  ];

  it.each(routes)('cannot %s', async (_label, method, url, body) => {
    const response = await call(t, method, url(b.tenantId), { cookie: a.cookie, body });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('not_found');
    // The same route works for B's own owner, so the 404 is isolation, not a broken route.
    if (method === 'GET') {
      expect((await call(t, method, url(b.tenantId), { cookie: b.cookie })).statusCode).toBe(200);
    }
  });

  it('answers exactly as it does for a business that does not exist', async () => {
    const missing = '01930000-0000-7000-8000-000000000000';
    const other = await call(t, 'GET', `/api/v1/t/${b.tenantId}`, { cookie: a.cookie });
    const none = await call(t, 'GET', `/api/v1/t/${missing}`, { cookie: a.cookie });
    expect(other.statusCode).toBe(none.statusCode);
    expect(other.json().error.message).toBe(none.json().error.message);
  });

  it("cannot change or remove B's member by naming it under A's own business", async () => {
    const patch = await call(
      t,
      'PATCH',
      `/api/v1/t/${a.tenantId}/members/${bMember.membershipId}`,
      {
        cookie: a.cookie,
        body: { role: 'admin' },
      },
    );
    expect(patch.statusCode).toBe(404);
    const remove = await call(
      t,
      'DELETE',
      `/api/v1/t/${a.tenantId}/members/${bMember.membershipId}`,
      {
        cookie: a.cookie,
      },
    );
    expect(remove.statusCode).toBe(404);

    const members = (
      await call(t, 'GET', `/api/v1/t/${b.tenantId}/members`, { cookie: b.cookie })
    ).json();
    const untouched = members.items.find((m: { id: string }) => m.id === bMember.membershipId);
    expect(untouched).toMatchObject({ role: 'dispatcher', status: 'active' });
  });

  it("cannot revoke B's invitation by naming it under A's own business", async () => {
    const response = await call(
      t,
      'DELETE',
      `/api/v1/t/${a.tenantId}/invitations/${bInvitationId}`,
      {
        cookie: a.cookie,
      },
    );
    expect(response.statusCode).toBe(404);
    const invitations = (
      await call(t, 'GET', `/api/v1/t/${b.tenantId}/invitations`, { cookie: b.cookie })
    ).json();
    expect(invitations.items.map((i: { id: string }) => i.id)).toContain(bInvitationId);
  });

  it('does not list B among A’s businesses or B’s people among A’s members', async () => {
    const me = (await call(t, 'GET', '/api/v1/auth/me', { cookie: a.cookie })).json();
    expect(me.memberships.map((m: { tenantId: string }) => m.tenantId)).toEqual([a.tenantId]);
    const members = (
      await call(t, 'GET', `/api/v1/t/${a.tenantId}/members`, { cookie: a.cookie })
    ).json();
    expect(members.items.map((m: { email: string }) => m.email)).toEqual([a.email]);
  });

  it("does not show B's events in A's audit log", async () => {
    const log = (
      await call(t, 'GET', `/api/v1/t/${a.tenantId}/audit-events?limit=100`, { cookie: a.cookie })
    ).json();
    expect(log.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(log)).not.toContain(b.tenantId);
    expect(JSON.stringify(log)).not.toContain(b.userId);
  });

  it('ignores a tenant id supplied in the body or a header', async () => {
    const response = await call(t, 'PATCH', `/api/v1/t/${a.tenantId}`, {
      cookie: a.cookie,
      body: { name: 'Alpha Heating Ltd', tenantId: b.tenantId },
      headers: { 'x-tenant-id': b.tenantId, 'org-id': b.tenantId },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().id).toBe(a.tenantId);
    const bTenant = (await call(t, 'GET', `/api/v1/t/${b.tenantId}`, { cookie: b.cookie })).json();
    expect(bTenant.name).toBe('Bravo Roofing');
  });

  it('treats a malformed tenant id as not found', async () => {
    for (const id of ['1', 'null', "'%20or%201=1--", '../../platform']) {
      const response = await call(t, 'GET', `/api/v1/t/${id}/members`, { cookie: a.cookie });
      expect(response.statusCode).toBe(404);
    }
  });

  it('requires a session before it says anything about a business', async () => {
    const response = await call(t, 'GET', `/api/v1/t/${b.tenantId}`);
    expect(response.statusCode).toBe(401);
  });
});

describe('a person in two businesses', () => {
  it('has a separate role in each and sees each only through its own path', async () => {
    // B's owner is invited into A as an analyst.
    await call(t, 'POST', `/api/v1/t/${a.tenantId}/invitations`, {
      cookie: a.cookie,
      body: { email: b.email, role: 'analyst' },
    });
    const { tokenFromMail } = await import('./helpers');
    const token = tokenFromMail(t.mailer.last(b.email));
    const accept = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
      cookie: b.cookie,
      body: { token },
    });
    expect(accept.statusCode).toBe(200);

    const me = (await call(t, 'GET', '/api/v1/auth/me', { cookie: b.cookie })).json();
    const roles = Object.fromEntries(
      me.memberships.map((m: { tenantId: string; role: string }) => [m.tenantId, m.role]),
    );
    expect(roles).toEqual({ [a.tenantId]: 'analyst', [b.tenantId]: 'owner' });

    // Owner powers in B do not carry over to A.
    expect((await call(t, 'GET', `/api/v1/t/${a.tenantId}`, { cookie: b.cookie })).statusCode).toBe(
      200,
    );
    expect(
      (await call(t, 'GET', `/api/v1/t/${a.tenantId}/members`, { cookie: b.cookie })).statusCode,
    ).toBe(403);
    expect(
      (
        await call(t, 'PATCH', `/api/v1/t/${a.tenantId}`, {
          cookie: b.cookie,
          body: { name: 'Hijacked' },
        })
      ).statusCode,
    ).toBe(403);
  });
});
