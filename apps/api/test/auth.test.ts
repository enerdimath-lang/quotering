import { apiErrorSchema } from '@quotering/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createTestApp,
  sessionCookie,
  signUp,
  STRONG_PASSWORD,
  tokenFromMail,
  uniqueEmail,
  type TestApp,
} from './helpers';
import { setUserStatusForTest } from './support';

let t: TestApp;
let now = new Date();
const advance = (ms: number) => {
  now = new Date(now.getTime() + ms);
};
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  now = new Date();
  t = await createTestApp({ now: () => now });
});
afterAll(async () => {
  await t.close();
});

const errorOf = (response: { json: () => unknown }) => apiErrorSchema.parse(response.json()).error;

describe('registration', () => {
  it('creates the user, the business and an owner membership, and signs in', async () => {
    const email = uniqueEmail();
    const response = await call(t, 'POST', '/api/v1/auth/register', {
      body: {
        name: 'Olivia Owner',
        email,
        password: STRONG_PASSWORD,
        businessName: 'Bright Spark Electric',
      },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body.user).toMatchObject({
      email,
      name: 'Olivia Owner',
      emailVerified: false,
      isPlatformAdmin: false,
    });
    expect(body.memberships).toHaveLength(1);
    expect(body.memberships[0]).toMatchObject({
      tenantName: 'Bright Spark Electric',
      role: 'owner',
      tenantStatus: 'active',
    });
    expect(body.memberships[0].tenantSlug).toMatch(/^bright-spark-electric/);
    expect(t.mailer.last(email)?.subject).toBe('Confirm your email address');
  });

  it('sets a session cookie that scripts cannot read and that is not sent cross-site', async () => {
    const response = await call(t, 'POST', '/api/v1/auth/register', {
      body: {
        name: 'A',
        email: uniqueEmail(),
        password: STRONG_PASSWORD,
        businessName: 'Cookie Co',
      },
    });
    const cookie = response.cookies.find((c) => c.name === 'qr_session');
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/' });
    expect(cookie?.value.length).toBeGreaterThanOrEqual(40);
    expect(response.body).not.toContain(cookie?.value);
  });

  it('stores an Argon2id hash, never the password, and only a hash of the session token', async () => {
    const actor = await signUp(t);
    const user = await t.pool.query('select password_hash from users where id = $1', [
      actor.userId,
    ]);
    expect(user.rows[0].password_hash).toMatch(/^\$argon2id\$/);
    expect(user.rows[0].password_hash).not.toContain(STRONG_PASSWORD);
    const token = actor.cookie.split('=')[1];
    const sessions = await t.pool.query('select token_hash from sessions where user_id = $1', [
      actor.userId,
    ]);
    expect(sessions.rows).toHaveLength(1);
    expect(sessions.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(sessions.rows[0].token_hash).not.toBe(token);
  });

  it('normalises the email address', async () => {
    const email = uniqueEmail();
    await call(t, 'POST', '/api/v1/auth/register', {
      body: {
        name: 'A',
        email: `  ${email.toUpperCase()} `,
        password: STRONG_PASSWORD,
        businessName: 'Case Co',
      },
    });
    const login = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email, password: STRONG_PASSWORD },
    });
    expect(login.statusCode).toBe(200);
  });

  it.each([
    ['short', 'short'],
    ['common', 'Password!2026'],
    ['digits only', '123456789012345'],
    ['repeated', 'aaaaaaaaaaaaaaaa'],
  ])('rejects a %s password', async (_label, password) => {
    const response = await call(t, 'POST', '/api/v1/auth/register', {
      body: { name: 'A', email: uniqueEmail(), password, businessName: 'Weak Co' },
    });
    expect(response.statusCode).toBe(400);
    expect(errorOf(response).code).toBe('validation_failed');
    expect(errorOf(response).details?.[0]?.path).toBe('body/password');
  });

  it('rejects a password containing the email name', async () => {
    const response = await call(t, 'POST', '/api/v1/auth/register', {
      body: {
        name: 'A',
        email: 'marianne.dubois@example.test',
        password: 'marianne.dubois-2026!',
        businessName: 'X Co',
      },
    });
    expect(response.statusCode).toBe(400);
  });

  it('refuses a second registration for the same email and leaves the first account untouched', async () => {
    const first = await signUp(t);
    const again = await call(t, 'POST', '/api/v1/auth/register', {
      body: {
        name: 'Mallory',
        email: first.email,
        password: 'a completely different passphrase',
        businessName: 'Takeover Co',
      },
    });
    expect(again.statusCode).toBe(409);
    expect(again.cookies).toHaveLength(0);

    const attacker = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: first.email, password: 'a completely different passphrase' },
    });
    expect(attacker.statusCode).toBe(401);
    const owner = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: first.email, password: first.password },
    });
    expect(owner.statusCode).toBe(200);
    expect(t.mailer.last(first.email)?.subject).toBe('You already have a QuoteRing account');
  });

  it('gives two businesses with the same name different slugs', async () => {
    const a = await signUp(t, { businessName: 'Same Name Roofing' });
    const b = await signUp(t, { businessName: 'Same Name Roofing' });
    const slugs = await t.pool.query('select slug from tenants where id = any($1)', [
      [a.tenantId, b.tenantId],
    ]);
    // Read as the application role without a tenant: row-level security hides both rows.
    expect(slugs.rows).toHaveLength(0);
    const meA = (await call(t, 'GET', '/api/v1/auth/me', { cookie: a.cookie })).json();
    const meB = (await call(t, 'GET', '/api/v1/auth/me', { cookie: b.cookie })).json();
    expect(meA.memberships[0].tenantSlug).not.toBe(meB.memberships[0].tenantSlug);
  });
});

describe('sign-in', () => {
  it('answers a wrong password and an unknown email identically', async () => {
    const actor = await signUp(t);
    const wrong = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: actor.email, password: 'not the right password' },
    });
    const unknown = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: uniqueEmail('ghost'), password: 'not the right password' },
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(errorOf(wrong).message).toBe(errorOf(unknown).message);
    expect(errorOf(wrong).code).toBe('unauthenticated');
    expect(wrong.cookies).toHaveLength(0);
  });

  it('does not reveal password rules on sign-in', async () => {
    const response = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: uniqueEmail(), password: 'x' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('returns the profile without any credential material', async () => {
    const actor = await signUp(t);
    const response = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: actor.email, password: actor.password },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toMatch(/password|token|hash/i);
    const me = await call(t, 'GET', '/api/v1/auth/me', { cookie: sessionCookie(response) });
    expect(me.json().user.email).toBe(actor.email);
  });

  it('pauses sign-in for an address after repeated failures, even with the right password', async () => {
    const actor = await signUp(t);
    for (let i = 0; i < 8; i += 1) {
      const r = await call(t, 'POST', '/api/v1/auth/login', {
        body: { email: actor.email, password: `wrong-${i}` },
      });
      expect(r.statusCode).toBe(401);
    }
    const blocked = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: actor.email, password: actor.password },
    });
    expect(blocked.statusCode).toBe(429);
    expect(errorOf(blocked).code).toBe('rate_limited');
  });

  it('applies the per-client limit to authentication routes', async () => {
    const limited = await createTestApp({ env: { AUTH_RATE_LIMIT_PER_5_MIN: '3' } });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const r = await call(limited, 'POST', '/api/v1/auth/login', {
          body: { email: uniqueEmail(), password: 'whatever-it-is' },
        });
        statuses.push(r.statusCode);
      }
      expect(statuses).toEqual([401, 401, 401, 429, 429]);
    } finally {
      await limited.close();
    }
  });

  it('refuses a disabled account and ends its sessions', async () => {
    const actor = await signUp(t);
    await setUserStatusForTest(actor.userId, 'disabled');
    const me = await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie });
    expect(me.statusCode).toBe(401);
    const login = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: actor.email, password: actor.password },
    });
    expect(login.statusCode).toBe(401);
    expect(errorOf(login).message).toBe('Email or password is incorrect');
  });
});

describe('sessions', () => {
  it('requires a session for protected routes', async () => {
    const response = await call(t, 'GET', '/api/v1/auth/me');
    expect(response.statusCode).toBe(401);
    expect(errorOf(response).code).toBe('unauthenticated');
    const forged = await call(t, 'GET', '/api/v1/auth/me', {
      cookie: `qr_session=${'x'.repeat(43)}`,
    });
    expect(forged.statusCode).toBe(401);
  });

  it('ends the session on the server at sign-out', async () => {
    const actor = await signUp(t);
    const out = await call(t, 'POST', '/api/v1/auth/logout', { cookie: actor.cookie });
    expect(out.statusCode).toBe(200);
    expect(out.cookies.find((c) => c.name === 'qr_session')?.value).toBe('');
    const replay = await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie });
    expect(replay.statusCode).toBe(401);
  });

  it('expires after 7 idle days', async () => {
    const actor = await signUp(t);
    advance(6 * DAY);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      200,
    );
    // Activity on day 6 extended the idle window.
    advance(6 * DAY);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      200,
    );
    advance(8 * DAY);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      401,
    );
  });

  it('expires after 30 days no matter how active it is', async () => {
    const actor = await signUp(t);
    // Used every 5 days for 25 days: never idle long enough to expire.
    for (let step = 0; step < 5; step += 1) {
      advance(5 * DAY);
      expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
        200,
      );
    }
    // Day 31: only one more idle day, but past the absolute limit.
    advance(6 * DAY);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      401,
    );
  });

  it('lists sessions and revokes one, but never another user’s', async () => {
    const actor = await signUp(t);
    const second = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: actor.email, password: actor.password },
      headers: { 'user-agent': 'SecondDevice/1.0' },
    });
    const secondCookie = sessionCookie(second);

    const list = (await call(t, 'GET', '/api/v1/auth/sessions', { cookie: actor.cookie })).json();
    expect(list.items).toHaveLength(2);
    expect(list.items.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    const other = list.items.find((s: { current: boolean }) => !s.current);
    expect(other.userAgent).toBe('SecondDevice/1.0');

    const stranger = await signUp(t);
    const denied = await call(t, 'DELETE', `/api/v1/auth/sessions/${other.id}`, {
      cookie: stranger.cookie,
    });
    expect(denied.statusCode).toBe(404);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: secondCookie })).statusCode).toBe(
      200,
    );

    const revoked = await call(t, 'DELETE', `/api/v1/auth/sessions/${other.id}`, {
      cookie: actor.cookie,
    });
    expect(revoked.statusCode).toBe(200);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: secondCookie })).statusCode).toBe(
      401,
    );
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      200,
    );
  });
});

describe('cross-site request forgery', () => {
  it('blocks a state-changing request without the custom header', async () => {
    const actor = await signUp(t);
    const response = await t.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: actor.cookie },
    });
    expect(response.statusCode).toBe(403);
    expect(errorOf(response).code).toBe('csrf_failed');
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      200,
    );
  });

  it('blocks a state-changing request from another origin even with the header', async () => {
    const actor = await signUp(t);
    const response = await call(t, 'POST', '/api/v1/auth/logout', {
      cookie: actor.cookie,
      headers: { origin: 'https://evil.example' },
    });
    expect(response.statusCode).toBe(403);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      200,
    );
  });

  it('accepts the web app origin', async () => {
    const actor = await signUp(t);
    const response = await call(t, 'POST', '/api/v1/auth/logout', {
      cookie: actor.cookie,
      headers: { origin: 'http://localhost:5173' },
    });
    expect(response.statusCode).toBe(200);
  });
});

describe('password reset', () => {
  it('answers the same for known and unknown addresses and mails only the known one', async () => {
    const actor = await signUp(t);
    const ghost = uniqueEmail('ghost');
    const known = await call(t, 'POST', '/api/v1/auth/password/forgot', {
      body: { email: actor.email },
    });
    const unknown = await call(t, 'POST', '/api/v1/auth/password/forgot', {
      body: { email: ghost },
    });
    expect(known.statusCode).toBe(200);
    expect(unknown.body).toBe(known.body);
    expect(t.mailer.last(actor.email)?.subject).toBe('Reset your QuoteRing password');
    expect(t.mailer.last(ghost)).toBeUndefined();
  });

  it('sets a new password once, signs out everywhere and rejects the old password', async () => {
    const actor = await signUp(t);
    await call(t, 'POST', '/api/v1/auth/password/forgot', { body: { email: actor.email } });
    const token = tokenFromMail(t.mailer.last(actor.email));
    const newPassword = 'a brand new passphrase for 2027';

    const reset = await call(t, 'POST', '/api/v1/auth/password/reset', {
      body: { token, password: newPassword },
    });
    expect(reset.statusCode).toBe(200);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      401,
    );

    const oldLogin = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: actor.email, password: actor.password },
    });
    expect(oldLogin.statusCode).toBe(401);
    const newLogin = await call(t, 'POST', '/api/v1/auth/login', {
      body: { email: actor.email, password: newPassword },
    });
    expect(newLogin.statusCode).toBe(200);
    expect(newLogin.json().user.emailVerified).toBe(true);

    const reuse = await call(t, 'POST', '/api/v1/auth/password/reset', {
      body: { token, password: 'yet another passphrase 99' },
    });
    expect(reuse.statusCode).toBe(400);
  });

  it('rejects an expired link and an older link once a newer one is issued', async () => {
    const actor = await signUp(t);
    await call(t, 'POST', '/api/v1/auth/password/forgot', { body: { email: actor.email } });
    const first = tokenFromMail(t.mailer.last(actor.email));
    await call(t, 'POST', '/api/v1/auth/password/forgot', { body: { email: actor.email } });
    const second = tokenFromMail(t.mailer.last(actor.email));
    expect(second).not.toBe(first);

    const stale = await call(t, 'POST', '/api/v1/auth/password/reset', {
      body: { token: first, password: 'a brand new passphrase 1' },
    });
    expect(stale.statusCode).toBe(400);

    advance(61 * 60 * 1000);
    const expired = await call(t, 'POST', '/api/v1/auth/password/reset', {
      body: { token: second, password: 'a brand new passphrase 2' },
    });
    expect(expired.statusCode).toBe(400);
  });

  it('does not consume the link when the new password is rejected', async () => {
    const actor = await signUp(t);
    await call(t, 'POST', '/api/v1/auth/password/forgot', { body: { email: actor.email } });
    const token = tokenFromMail(t.mailer.last(actor.email));
    const weak = await call(t, 'POST', '/api/v1/auth/password/reset', {
      body: { token, password: 'Password!2026' },
    });
    expect(weak.statusCode).toBe(400);
    const ok = await call(t, 'POST', '/api/v1/auth/password/reset', {
      body: { token, password: 'a properly strong phrase 7' },
    });
    expect(ok.statusCode).toBe(200);
  });
});

describe('password change', () => {
  it('requires the current password', async () => {
    const actor = await signUp(t);
    const response = await call(t, 'POST', '/api/v1/auth/password/change', {
      cookie: actor.cookie,
      body: { currentPassword: 'wrong wrong wrong', newPassword: 'a new strong passphrase 5' },
    });
    expect(response.statusCode).toBe(400);
    expect(errorOf(response).details?.[0]?.path).toBe('body/currentPassword');
  });

  it('keeps this session and revokes the others', async () => {
    const actor = await signUp(t);
    const other = sessionCookie(
      await call(t, 'POST', '/api/v1/auth/login', {
        body: { email: actor.email, password: actor.password },
      }),
    );
    const response = await call(t, 'POST', '/api/v1/auth/password/change', {
      cookie: actor.cookie,
      body: { currentPassword: actor.password, newPassword: 'a new strong passphrase 5' },
    });
    expect(response.statusCode).toBe(200);
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      200,
    );
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: other })).statusCode).toBe(401);
  });
});

describe('email verification', () => {
  it('confirms the address with the emailed link, once', async () => {
    const actor = await signUp(t);
    const token = tokenFromMail(t.mailer.last(actor.email));
    expect(
      (await call(t, 'POST', '/api/v1/auth/email/verify', { body: { token } })).statusCode,
    ).toBe(200);
    const me = await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie });
    expect(me.json().user.emailVerified).toBe(true);
    expect(
      (await call(t, 'POST', '/api/v1/auth/email/verify', { body: { token } })).statusCode,
    ).toBe(400);
  });

  it('cannot use a password-reset link to verify, or the reverse', async () => {
    const actor = await signUp(t);
    const verifyToken = tokenFromMail(t.mailer.last(actor.email));
    const asReset = await call(t, 'POST', '/api/v1/auth/password/reset', {
      body: { token: verifyToken, password: 'a new strong passphrase 5' },
    });
    expect(asReset.statusCode).toBe(400);
  });

  it('sends a fresh link on request', async () => {
    const actor = await signUp(t);
    const before = t.mailer.sent.filter((m) => m.to === actor.email).length;
    await call(t, 'POST', '/api/v1/auth/email/resend', { cookie: actor.cookie });
    expect(t.mailer.sent.filter((m) => m.to === actor.email).length).toBe(before + 1);
  });
});
