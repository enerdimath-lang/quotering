import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMember,
  call,
  createTestApp,
  sessionCookie,
  signUp,
  STRONG_PASSWORD,
  tokenFromMail,
  uniqueEmail,
  type Actor,
  type TestApp,
} from './helpers';

let t: TestApp;
let owner: Actor;
let now = new Date();
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  now = new Date();
  t = await createTestApp({ now: () => now });
  owner = await signUp(t, { businessName: 'Invite Co' });
});
afterAll(async () => {
  await t.close();
});

async function invite(email: string, role = 'dispatcher', by: Actor = owner) {
  const response = await call(t, 'POST', `/api/v1/t/${by.tenantId}/invitations`, {
    cookie: by.cookie,
    body: { email, role },
  });
  return {
    response,
    token: response.statusCode === 201 ? tokenFromMail(t.mailer.last(email)) : '',
  };
}

describe('an unconfirmed email address', () => {
  it('stops invitations and going live until the emailed link is opened', async () => {
    t.emailsUnconfirmed = true;
    try {
      const b = await signUp(t);
      const refused = await invite(uniqueEmail('invitee'), 'dispatcher', b);
      expect(refused.response.statusCode).toBe(422);
      expect(refused.response.json().error.message).toContain('Confirm your email address');
      const verified = await call(t, 'POST', '/api/v1/auth/email/verify', {
        body: { token: tokenFromMail(t.mailer.last(b.email)) },
      });
      expect(verified.statusCode, verified.body).toBe(200);
      expect((await invite(uniqueEmail('invitee'), 'dispatcher', b)).response.statusCode).toBe(201);
    } finally {
      t.emailsUnconfirmed = false;
    }
  });
});

describe('inviting', () => {
  it('emails a link and never returns or stores the token itself', async () => {
    const email = uniqueEmail('invitee');
    const { response, token } = await invite(email);
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ email, role: 'dispatcher' });
    expect(response.body).not.toContain(token);
    const mail = t.mailer.last(email);
    expect(mail?.subject).toContain('Invite Co');
    expect(mail?.text).toContain('Dispatcher');
    const stored = await call(t, 'GET', `/api/v1/t/${owner.tenantId}/invitations`, {
      cookie: owner.cookie,
    });
    expect(stored.body).not.toContain(token);
  });

  it('refuses a second pending invitation and an invitation for an existing member', async () => {
    const email = uniqueEmail('invitee');
    expect((await invite(email)).response.statusCode).toBe(201);
    const again = await invite(email);
    expect(again.response.statusCode).toBe(409);

    const member = await addMember(t, owner, 'analyst');
    const existing = await invite(member.email);
    expect(existing.response.statusCode).toBe(409);
    expect(existing.response.json().error.message).toBe('This person is already on the team');
  });

  it('allows a new invitation after the previous one expired or was revoked', async () => {
    const email = uniqueEmail('invitee');
    const first = await invite(email);
    await call(t, 'DELETE', `/api/v1/t/${owner.tenantId}/invitations/${first.response.json().id}`, {
      cookie: owner.cookie,
    });
    const second = await invite(email);
    expect(second.response.statusCode).toBe(201);

    // Eight days on, the invitation has expired. So has the owner’s idle session: sign in again.
    now = new Date(now.getTime() + 8 * DAY);
    try {
      const login = await call(t, 'POST', '/api/v1/auth/login', {
        body: { email: owner.email, password: owner.password },
      });
      const third = await invite(email, 'dispatcher', { ...owner, cookie: sessionCookie(login) });
      expect(third.response.statusCode).toBe(201);
    } finally {
      now = new Date();
    }
  });
});

describe('accepting as a new person', () => {
  it('shows who invited them before they commit', async () => {
    const email = uniqueEmail('invitee');
    const { token } = await invite(email, 'technician');
    const preview = await call(t, 'POST', '/api/v1/auth/invitations/preview', { body: { token } });
    expect(preview.json()).toEqual({
      tenantName: 'Invite Co',
      email,
      role: 'technician',
      accountExists: false,
    });
  });

  it('creates a verified account with the invited role and signs in', async () => {
    const email = uniqueEmail('invitee');
    const { token } = await invite(email, 'technician');
    const accept = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
      body: { token, name: 'Tariq Tech', password: STRONG_PASSWORD },
    });
    expect(accept.statusCode).toBe(200);
    expect(accept.json()).toEqual({ tenantId: owner.tenantId });

    const me = (await call(t, 'GET', '/api/v1/auth/me', { cookie: sessionCookie(accept) })).json();
    expect(me.user).toMatchObject({ email, name: 'Tariq Tech', emailVerified: true });
    expect(me.memberships).toEqual([
      expect.objectContaining({ tenantId: owner.tenantId, role: 'technician' }),
    ]);
  });

  it('requires a name and a strong password', async () => {
    const { token } = await invite(uniqueEmail('invitee'));
    const missing = await call(t, 'POST', '/api/v1/auth/invitations/accept', { body: { token } });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.details.map((d: { path: string }) => d.path)).toEqual([
      'body/name',
      'body/password',
    ]);
    const weak = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
      body: { token, name: 'N', password: 'Password!2026' },
    });
    expect(weak.statusCode).toBe(400);
    // Neither failure used up the invitation.
    const ok = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
      body: { token, name: 'N', password: STRONG_PASSWORD },
    });
    expect(ok.statusCode).toBe(200);
  });

  it('works once: a used, revoked, expired or made-up token is refused the same way', async () => {
    const used = await invite(uniqueEmail('invitee'));
    await call(t, 'POST', '/api/v1/auth/invitations/accept', {
      body: { token: used.token, name: 'N', password: STRONG_PASSWORD },
    });

    const revoked = await invite(uniqueEmail('invitee'));
    await call(
      t,
      'DELETE',
      `/api/v1/t/${owner.tenantId}/invitations/${revoked.response.json().id}`,
      { cookie: owner.cookie },
    );

    const expired = await invite(uniqueEmail('invitee'));
    const messages = new Set<string>();
    for (const token of [used.token, revoked.token, 'x'.repeat(43)]) {
      const response = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
        body: { token, name: 'N', password: STRONG_PASSWORD },
      });
      expect(response.statusCode).toBe(400);
      messages.add(response.json().error.message);
      expect(
        (await call(t, 'POST', '/api/v1/auth/invitations/preview', { body: { token } })).statusCode,
      ).toBe(400);
    }
    now = new Date(now.getTime() + 8 * DAY);
    const late = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
      body: { token: expired.token, name: 'N', password: STRONG_PASSWORD },
    });
    now = new Date();
    expect(late.statusCode).toBe(400);
    messages.add(late.json().error.message);
    expect(messages.size).toBe(1);
  });

  it('creates exactly one membership when the same link is submitted twice at once', async () => {
    const email = uniqueEmail('invitee');
    const { token } = await invite(email);
    const body = { token, name: 'Racer', password: STRONG_PASSWORD };
    const results = await Promise.all([
      call(t, 'POST', '/api/v1/auth/invitations/accept', { body }),
      call(t, 'POST', '/api/v1/auth/invitations/accept', { body }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).not.toEqual([200, 200]);
    expect(results.some((r) => r.statusCode === 200)).toBe(true);
    const members = (
      await call(t, 'GET', `/api/v1/t/${owner.tenantId}/members`, { cookie: owner.cookie })
    ).json();
    expect(members.items.filter((m: { email: string }) => m.email === email)).toHaveLength(1);
  });
});

describe('accepting with an existing account', () => {
  it('requires signing in as the invited address', async () => {
    const existing = await signUp(t);
    const { token } = await invite(existing.email, 'analyst');

    const preview = (
      await call(t, 'POST', '/api/v1/auth/invitations/preview', { body: { token } })
    ).json();
    expect(preview.accountExists).toBe(true);

    const anonymous = await call(t, 'POST', '/api/v1/auth/invitations/accept', { body: { token } });
    expect(anonymous.statusCode).toBe(401);

    // Supplying a password must not take over or reset the existing account.
    const takeover = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
      body: { token, name: 'Mallory', password: 'an attacker chosen passphrase' },
    });
    expect(takeover.statusCode).toBe(401);
    const login = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: existing.email, password: 'an attacker chosen passphrase' },
    });
    expect(login.statusCode).toBe(401);

    const someoneElse = await signUp(t);
    const wrong = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
      cookie: someoneElse.cookie,
      body: { token },
    });
    expect(wrong.statusCode).toBe(403);

    const right = await call(t, 'POST', '/api/v1/auth/invitations/accept', {
      cookie: existing.cookie,
      body: { token },
    });
    expect(right.statusCode).toBe(200);
    expect(right.cookies).toHaveLength(0);
    const me = (await call(t, 'GET', '/api/v1/auth/me', { cookie: existing.cookie })).json();
    expect(me.memberships.map((m: { tenantId: string }) => m.tenantId).sort()).toEqual(
      [existing.tenantId, owner.tenantId].sort(),
    );
  });
});
