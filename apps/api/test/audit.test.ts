import { withAdmin } from '@quotering/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMember,
  call,
  createTestApp,
  signUp,
  uniqueEmail,
  type Actor,
  type TestApp,
} from './helpers';
import { auditActions } from './support';

let t: TestApp;
let owner: Actor;

beforeAll(async () => {
  t = await createTestApp();
  owner = await signUp(t);
});
afterAll(async () => {
  await t.close();
});

describe('audit trail', () => {
  it('records sign-in, failed sign-in and sign-out', async () => {
    await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: owner.email, password: 'definitely wrong' },
    });
    const login = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: owner.email, password: owner.password },
    });
    const cookie = `qr_session=${login.cookies[0]?.value}`;
    await call(t, 'POST', '/api/v1/auth/logout', { cookie });
    expect(await auditActions({ actorUserId: owner.userId })).toEqual(
      expect.arrayContaining(['tenant.created', 'auth.login_failed', 'auth.login', 'auth.logout']),
    );
  });

  it('records a failed sign-in for an unknown address without storing the address', async () => {
    const email = uniqueEmail('ghost');
    await call(t, 'POST', '/api/v1/auth/login', { body: { email, password: 'whatever it is' } });
    const rows = await withAdmin((admin) =>
      admin.query(
        "select metadata::text as m from audit_events where action = 'auth.login_failed' and metadata->>'reason' = 'unknown_email'",
      ),
    );
    expect(rows.rowCount).toBeGreaterThan(0);
    expect(rows.rows.map((r: { m: string }) => r.m).join()).not.toContain(email);
  });

  it('records invitations, role changes and removals with who did what', async () => {
    const member = await addMember(t, owner, 'dispatcher');
    const path = `/api/v1/t/${owner.tenantId}/members/${member.membershipId}`;
    await call(t, 'PATCH', path, { cookie: owner.cookie, body: { role: 'admin' } });
    await call(t, 'PATCH', path, { cookie: owner.cookie, body: { status: 'disabled' } });
    await call(t, 'DELETE', path, { cookie: owner.cookie });

    const log = (
      await call(t, 'GET', `/api/v1/t/${owner.tenantId}/audit-events?limit=50`, {
        cookie: owner.cookie,
      })
    ).json();
    const actions = log.items.map((e: { action: string }) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'invitation.created',
        'invitation.accepted',
        'member.role_changed',
        'member.disabled',
        'member.removed',
      ]),
    );
    const change = log.items.find((e: { action: string }) => e.action === 'member.role_changed');
    expect(change).toMatchObject({
      actorUserId: owner.userId,
      actorName: 'Olivia Owner',
      targetType: 'membership',
      targetId: member.membershipId,
      metadata: { from: 'dispatcher', to: 'admin', userId: member.userId },
    });
  });

  it('does not record a change that was refused', async () => {
    const before = (await auditActions({ tenantId: owner.tenantId })).length;
    const members = (
      await call(t, 'GET', `/api/v1/t/${owner.tenantId}/members`, { cookie: owner.cookie })
    ).json();
    const mine = members.items.find((m: { userId: string }) => m.userId === owner.userId);
    await call(t, 'PATCH', `/api/v1/t/${owner.tenantId}/members/${mine.id}`, {
      cookie: owner.cookie,
      body: { role: 'analyst' },
    });
    expect((await auditActions({ tenantId: owner.tenantId })).length).toBe(before);
  });

  it('pages newest first without gaps or repeats', async () => {
    const fresh = await signUp(t);
    for (let i = 0; i < 5; i += 1) {
      await call(t, 'PATCH', `/api/v1/t/${fresh.tenantId}`, {
        cookie: fresh.cookie,
        body: { name: `Renamed ${i}` },
      });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : '?limit=2';
      const page = (
        await call(t, 'GET', `/api/v1/t/${fresh.tenantId}/audit-events${query}`, {
          cookie: fresh.cookie,
        })
      ).json();
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items.map((e: { id: string }) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    // Ids are time-ordered, so newest-first means descending.
    expect([...seen].sort().reverse()).toEqual(seen);
  });

  it('cannot be altered or erased by the application', async () => {
    await expect(t.pool.query("update audit_events set action = 'tampered'")).rejects.toThrow(
      /permission denied/,
    );
    await expect(t.pool.query('delete from audit_events')).rejects.toThrow(/permission denied/);
    await expect(t.pool.query('truncate audit_events')).rejects.toThrow(/permission denied/);
  });
});
