import { base32Decode, runRetention, stepAt, totpCode } from '@quotering/core';
import { newId } from '@quotering/db';
import { withAdmin } from '@quotering/db/testing';
import type { MeResponse, PlanResponse } from '@quotering/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addMember,
  call,
  createTestApp,
  sessionCookie,
  signUp,
  STRONG_PASSWORD,
  type Actor,
  type TestApp,
} from './helpers';
import { auditActions, makePlatformAdmin, setBusinessForTest } from './support';

let t: TestApp;
const START = new Date('2027-03-08T15:00:00Z');
let fixedNow = START;
const DAY = 24 * 3_600_000;

beforeAll(async () => {
  t = await createTestApp({
    now: () => fixedNow,
    env: { METRICS_TOKEN: 'metrics-token-for-tests-0123456789abcdef' },
  });
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  fixedNow = START;
  t.sender.clear();
  t.pendingJobs.length = 0;
});

// Business numbers are unique across the whole database, and the test database keeps its rows
// between runs. Earlier runs started at a random place below 700,000, so this starts above it,
// from the clock: two runs would have to start 290,000 seconds apart to overlap.
let counter = 700000 + (Math.floor(Date.now() / 1000) % 290000);
const newPhone = () => `+1212${String(5000000 + (counter += 1)).padStart(7, '0')}`;
const api = (actor: Actor) => `/api/v1/t/${actor.tenantId}`;
const get = (owner: Actor, path: string, as: Actor = owner) =>
  call(t, 'GET', `${api(owner)}${path}`, { cookie: as.cookie });
const send = (
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  owner: Actor,
  path: string,
  body?: unknown,
  as: Actor = owner,
) => call(t, method, `${api(owner)}${path}`, { cookie: as.cookie, body });

async function setPlan(b: Actor, plan: string, overrides: Record<string, boolean> = {}) {
  const admin = await signUp(t);
  await makePlatformAdmin(admin.userId);
  const response = await call(t, 'PUT', `/api/v1/platform/tenants/${b.tenantId}/plan`, {
    cookie: admin.cookie,
    body: { plan, overrides },
  });
  expect(response.statusCode).toBe(200);
}

async function lead(b: Actor, overrides: Record<string, unknown> = {}) {
  const response = await send('POST', b, '/leads', {
    name: 'Casey Customer',
    phone: newPhone(),
    email: `casey-${newId().slice(0, 8)}@example.com`,
    source: 'phone',
    postalCode: '10001',
    message: 'Leak under the sink at 12 Elm Street',
    consent: true,
    ...overrides,
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ lead: { id: string; contactId: string } }>().lead;
}

describe('plans', () => {
  it('start as a trial with everything, and say so in the session', async () => {
    const b = await signUp(t);
    const me = (await call(t, 'GET', '/api/v1/auth/me', { cookie: b.cookie })).json<MeResponse>();
    expect(me.memberships[0]?.features).toEqual([
      'assistant',
      'campaigns',
      'integrations',
      'payments',
      'reports_export',
    ]);
    const plan = (await get(b, '/plan')).json<PlanResponse>();
    expect(plan).toMatchObject({
      plan: 'trial',
      limits: { members: 25, messagesPerMonth: 500 },
      usage: { members: 1, messagesThisMonth: 0, monthStart: '2027-03-01T00:00:00.000Z' },
    });
  });

  it('refuse what the plan leaves out, in the API, after the permission check', async () => {
    const b = await signUp(t);
    await setPlan(b, 'starter');
    const me = (await call(t, 'GET', '/api/v1/auth/me', { cookie: b.cookie })).json<MeResponse>();
    expect(me.memberships[0]?.features).toEqual(['assistant', 'reports_export']);

    for (const [method, path, body] of [
      ['GET', '/integrations', undefined],
      ['GET', '/api-keys', undefined],
      ['GET', '/payment-connection', undefined],
      ['GET', '/campaigns', undefined],
      ['POST', '/campaigns/preview', { audience: { kind: 'seasonal', serviceId: null } }],
    ] as const) {
      const response = method === 'GET' ? await get(b, path) : await send('POST', b, path, body);
      expect(response.statusCode, path).toBe(403);
      expect(response.json<{ error: { code: string } }>().error.code, path).toBe(
        'feature_unavailable',
      );
    }
    // Still allowed by the plan.
    expect(
      (await get(b, '/reports/export?dataset=leads&from=2027-03-08&to=2027-03-08')).statusCode,
    ).toBe(200);

    // A role without the permission gets the same answer as before, learning nothing about the plan.
    const dispatcher = await addMember(t, b, 'dispatcher');
    expect(
      (await get(b, '/integrations', dispatcher)).json<{ error: { code: string } }>().error.code,
    ).toBe('forbidden');

    // An override gives one feature back.
    await setPlan(b, 'starter', { integrations: true });
    expect((await get(b, '/integrations')).statusCode).toBe(200);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('platform.plan_changed');
  });

  it('close the public API too when integrations are not included', async () => {
    const b = await signUp(t);
    const key = (
      await send('POST', b, '/api-keys', { name: 'Server', scopes: ['leads:read'] })
    ).json<{
      secret: string;
    }>().secret;
    const list = () =>
      call(t, 'GET', '/api/v1/ext/leads', { headers: { authorization: `Bearer ${key}` } });
    expect((await list()).statusCode).toBe(200);
    await setPlan(b, 'starter');
    expect((await list()).statusCode).toBe(403);
  });

  it('can only be changed by the platform, also when someone writes to the database directly', async () => {
    const b = await signUp(t);
    expect(
      (
        await call(t, 'PUT', `/api/v1/platform/tenants/${b.tenantId}/plan`, {
          cookie: b.cookie,
          body: { plan: 'pro' },
        })
      ).statusCode,
    ).toBe(403);
    const { createDatabase, withTenant, schema, eq } = await import('@quotering/db');
    const db = createDatabase(t.pool);
    await expect(
      withTenant(db, b.tenantId, (tx) =>
        tx.update(schema.tenants).set({ plan: 'pro' }).where(eq(schema.tenants.id, b.tenantId)),
      ),
    ).rejects.toThrow();
    // Its own name is still the business's to change.
    await withTenant(db, b.tenantId, (tx) =>
      tx.update(schema.tenants).set({ name: 'Renamed' }).where(eq(schema.tenants.id, b.tenantId)),
    );
  });

  it('count open invitations against the seats', async () => {
    const b = await signUp(t);
    await setPlan(b, 'starter');
    for (let index = 0; index < 4; index += 1) {
      const invited = await send('POST', b, '/invitations', {
        email: `seat-${index}-${newId().slice(0, 6)}@example.test`,
        role: 'dispatcher',
      });
      expect(invited.statusCode).toBe(201);
    }
    const full = await send('POST', b, '/invitations', {
      email: `seat-full-${newId().slice(0, 6)}@example.test`,
      role: 'dispatcher',
    });
    expect(full.statusCode).toBe(422);
    expect((await get(b, '/plan')).json<PlanResponse>().usage.members).toBe(5);
  });

  it('hold messages back once the monthly allowance is used, except opt-out confirmations', async () => {
    const b = await signUp(t);
    await setBusinessForTest(b.tenantId, {
      mode: 'live',
      country: 'US',
      timeZone: 'America/New_York',
    });
    expect(
      (
        await send('POST', b, '/phone-numbers', {
          number: newPhone(),
          label: 'Main',
          forwardTo: newPhone(),
        })
      ).statusCode,
    ).toBe(201);
    const customer = await lead(b);
    // Fill the allowance with messages sent earlier this month.
    await withAdmin(async (admin) => {
      const conversation = newId();
      const number = await admin.query('select id from phone_numbers where tenant_id = $1', [
        b.tenantId,
      ]);
      await admin.query(
        "insert into conversations (id, tenant_id, phone_number_id, contact_id, channel, address) values ($1, $2, $3, $4, 'sms', $5)",
        [
          conversation,
          b.tenantId,
          (number.rows[0] as { id: string }).id,
          customer.contactId,
          newPhone(),
        ],
      );
      await admin.query(
        `insert into messages (id, tenant_id, conversation_id, direction, author, body, purpose, status, created_at)
         select gen_random_uuid(), $1, $2, 'outbound', 'staff', 'earlier', 'conversation', 'sent', $3
           from generate_series(1, 499)`,
        [b.tenantId, conversation, new Date(START.getTime() - DAY)],
      );
    });
    const { textCustomer } = await import('@quotering/core');
    const { createDatabase, withTenant } = await import('@quotering/db');
    const deps = { ...t.app.messaging, db: createDatabase(t.pool) };
    const textNow = () =>
      withTenant(deps.db, b.tenantId, (tx) =>
        textCustomer(deps, tx, b.tenantId, customer.contactId, {
          body: 'Your visit is tomorrow',
          idempotencyKey: `limit-${newId()}`,
          now: fixedNow,
        }),
      );
    // The 500th message of the month is the last one allowed, and it really goes out.
    expect(await textNow()).toMatchObject({ status: 'queued' });
    expect(await t.runJobs()).toEqual(['sent']);
    const result = await textNow();
    expect(result).toMatchObject({ status: 'blocked', blockedReason: 'plan_limit' });
    expect((await get(b, '/plan')).json<PlanResponse>().usage.messagesThisMonth).toBe(500);

    // A new month, a new allowance.
    fixedNow = new Date('2027-04-01T12:00:00Z');
    const next = await withTenant(deps.db, b.tenantId, (tx) =>
      textCustomer(deps, tx, b.tenantId, customer.contactId, {
        body: 'Your visit is tomorrow',
        idempotencyKey: `limit-${newId()}`,
        now: fixedNow,
      }),
    );
    expect(next?.blockedReason).not.toBe('plan_limit');
  });
});

describe('removing a customer’s personal data', () => {
  it('removes names, numbers, messages, notes and files, and keeps amounts', async () => {
    const b = await signUp(t);
    const customer = await lead(b);
    const evidence = await call(t, 'POST', `${api(b)}/leads/${customer.id}/evidence`, {
      cookie: b.cookie,
      body: png(),
      headers: { 'content-type': 'image/png', 'x-file-name': 'sink.png' },
    });
    expect(evidence.statusCode).toBe(201);
    const stored = () => [...t.storage.files.keys()].filter((key) => key.startsWith(b.tenantId));
    expect(stored()).toHaveLength(1);
    await withAdmin((admin) =>
      admin.query(
        "insert into conversations (id, tenant_id, contact_id, channel, address) values ($1, $2, $3, 'web_chat', 'hash-abc')",
        [newId(), b.tenantId, customer.contactId],
      ),
    );

    const removed = await send('DELETE', b, `/contacts/${customer.contactId}`);
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toMatchObject({ contacts: 1, identities: 2, files: 1 });
    expect(stored()).toHaveLength(0);

    const left = await withAdmin(async (admin) => {
      const one = async (sql: string): Promise<unknown[]> =>
        (await admin.query(sql, [b.tenantId])).rows as unknown[];
      return {
        contacts: await one('select name from contacts where tenant_id = $1'),
        identities: await one('select value from contact_identities where tenant_id = $1'),
        consent: await one('select id from consent_records where tenant_id = $1'),
        leads: await one('select message, postal_code, utm from leads where tenant_id = $1'),
        timeline: await one(
          "select data from timeline_events where tenant_id = $1 and data <> '{}'::jsonb",
        ),
        conversations: await one('select address from conversations where tenant_id = $1'),
        files: await one(
          'select storage_key, original_name from evidence_items where tenant_id = $1',
        ),
      };
    });
    expect(left.contacts).toEqual([{ name: 'Deleted customer' }]);
    expect(left.identities).toEqual([]);
    expect(left.consent).toEqual([]);
    expect(left.leads).toEqual([
      {
        message: null,
        postal_code: null,
        utm: { source: null, medium: null, campaign: null, term: null, content: null },
      },
    ]);
    expect(left.timeline).toEqual([]);
    expect(left.conversations[0]).toMatchObject({ address: expect.stringMatching(/^deleted:/) });
    expect(left.files).toEqual([{ storage_key: null, original_name: null }]);
    const audit = await withAdmin(async (admin) => {
      const result = await admin.query(
        "select metadata::text as m from audit_events where tenant_id = $1 and action = 'contact.deleted'",
        [b.tenantId],
      );
      return (result.rows[0] as { m: string }).m;
    });
    expect(audit).not.toMatch(/Casey|example\.com|Elm/);
    expect((await send('DELETE', b, `/contacts/${customer.contactId}`)).statusCode).toBe(200);
  });

  it('is for owners and office managers of the same business only', async () => {
    const b = await signUp(t);
    const customer = await lead(b);
    const dispatcher = await addMember(t, b, 'dispatcher');
    expect(
      (await send('DELETE', b, `/contacts/${customer.contactId}`, undefined, dispatcher))
        .statusCode,
    ).toBe(403);
    const other = await signUp(t);
    expect((await send('DELETE', other, `/contacts/${customer.contactId}`)).statusCode).toBe(404);
    expect(
      (
        await call(t, 'DELETE', `${api(b)}/contacts/${customer.contactId}`, {
          cookie: other.cookie,
        })
      ).statusCode,
    ).toBe(404);
  });
});

describe('retention', () => {
  it('removes provider records past their keeping period, and only those', async () => {
    const b = await signUp(t);
    await withAdmin(async (admin) => {
      for (const days of [100, 10]) {
        await admin.query(
          "insert into webhook_events (id, tenant_id, provider, external_event_id, kind, received_at) values ($1, $2, 'twilio', $3, 'sms', $4)",
          [newId(), b.tenantId, `ev-${newId()}`, new Date(START.getTime() - days * DAY)],
        );
      }
      await admin.query(
        "insert into outbound_events (id, tenant_id, type, entity_id, data, created_at, dispatched_at) values ($1, $2, 'lead.created', $3, '{}', $4, $4), ($5, $2, 'lead.created', $3, '{}', $4, null)",
        [newId(), b.tenantId, newId(), new Date(START.getTime() - 40 * DAY), newId()],
      );
    });
    const removed = await runRetention({ db: t.app.messaging.db, now: () => fixedNow }, [
      b.tenantId,
    ]);
    expect(removed).toEqual({ webhookEvents: 1, outboundEvents: 1, paymentEvents: 0 });
  });
});

describe('the activity log file', () => {
  it('holds the business’s own events for the chosen days, and is itself recorded', async () => {
    // Audit events are stamped by the database's clock, so the file is asked for today.
    const today = new Date().toISOString().slice(0, 10);
    const b = await signUp(t);
    await lead(b);
    const other = await signUp(t);
    await lead(other);
    const file = await get(b, `/audit-events/export?from=${today}&to=${today}&action=lead.`);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('text/csv; charset=utf-8');
    const lines = file.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toBe('Time,Action,By,Target type,Target,Details');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('lead.created');
    expect(await auditActions({ tenantId: b.tenantId })).toContain('audit.exported');
    expect((await get(b, '/audit-events/export?from=2027-03-09&to=2027-03-08')).statusCode).toBe(
      400,
    );
    const analyst = await addMember(t, b, 'analyst');
    expect(
      (await get(b, `/audit-events/export?from=${today}&to=${today}`, analyst)).statusCode,
    ).toBe(403);
  });
});

const codeFor = (secret: string, at = fixedNow) => totpCode(base32Decode(secret), stepAt(at));

describe('two-step sign-in', () => {
  async function enable(actor: Actor) {
    const setup = await call(t, 'POST', '/api/v1/auth/mfa/setup', { cookie: actor.cookie });
    expect(setup.statusCode).toBe(200);
    const { secret, otpauthUrl } = setup.json<{ secret: string; otpauthUrl: string }>();
    expect(otpauthUrl).toContain(`secret=${secret}`);
    const wrong = codeFor(secret) === '123456' ? '654321' : '123456';
    expect(
      (
        await call(t, 'POST', '/api/v1/auth/mfa/enable', {
          cookie: actor.cookie,
          body: { code: wrong },
        })
      ).statusCode,
    ).toBe(400);
    const enabled = await call(t, 'POST', '/api/v1/auth/mfa/enable', {
      cookie: actor.cookie,
      body: { code: codeFor(secret) },
    });
    expect(enabled.statusCode).toBe(200);
    return { secret, recoveryCodes: enabled.json<{ recoveryCodes: string[] }>().recoveryCodes };
  }
  const login = (actor: Actor) =>
    call(t, 'POST', '/api/v1/auth/login', {
      body: { email: actor.email, password: STRONG_PASSWORD },
    });

  it('ends every other session of the person when it is turned on', async () => {
    const actor = await signUp(t);
    // A second device, signed in with the password alone before the second step existed.
    const other = sessionCookie(await login(actor));
    const me = (cookie: string) => call(t, 'GET', '/api/v1/auth/me', { cookie });
    expect((await me(other)).statusCode).toBe(200);

    await enable(actor);

    expect((await me(other)).statusCode).toBe(401);
    expect((await me(actor.cookie)).statusCode).toBe(200);
  });

  it('needs a code after the password, and a code works once', async () => {
    const actor = await signUp(t);
    const { secret, recoveryCodes } = await enable(actor);
    expect(recoveryCodes).toHaveLength(10);
    const stored = await withAdmin(async (admin) => {
      const result = await admin.query('select totp_secret from users where id = $1', [
        actor.userId,
      ]);
      return (result.rows[0] as { totp_secret: string }).totp_secret;
    });
    expect(stored).toMatch(/^v1:/);
    expect(stored).not.toContain(secret);

    const first = await login(actor);
    expect(first.statusCode).toBe(200);
    const { challenge, mfaRequired } = first.json<{ challenge: string; mfaRequired: boolean }>();
    expect(mfaRequired).toBe(true);
    expect(first.cookies.find((c) => c.name.endsWith('qr_session'))).toBeUndefined();

    // The code that turned it on was spent; the next step's code is needed.
    fixedNow = new Date(START.getTime() + 30_000);
    const signedIn = await call(t, 'POST', '/api/v1/auth/login/mfa', {
      body: { challenge, code: codeFor(secret) },
    });
    expect(signedIn.statusCode).toBe(200);
    expect(signedIn.json<MeResponse>().user.mfaEnabled).toBe(true);
    expect(sessionCookie(signedIn)).toBeTruthy();

    // The same code again, on a fresh challenge, is refused.
    const again = (await login(actor)).json<{ challenge: string }>().challenge;
    expect(
      (
        await call(t, 'POST', '/api/v1/auth/login/mfa', {
          body: { challenge: again, code: codeFor(secret) },
        })
      ).statusCode,
    ).toBe(401);
  });

  it('takes a recovery code once, and ends a challenge after five wrong codes', async () => {
    const actor = await signUp(t);
    const { recoveryCodes } = await enable(actor);
    const challenge = (await login(actor)).json<{ challenge: string }>().challenge;
    const recovery = recoveryCodes[0] ?? '';
    expect(
      (await call(t, 'POST', '/api/v1/auth/login/mfa', { body: { challenge, code: recovery } }))
        .statusCode,
    ).toBe(200);
    const next = (await login(actor)).json<{ challenge: string }>().challenge;
    expect(
      (
        await call(t, 'POST', '/api/v1/auth/login/mfa', {
          body: { challenge: next, code: recovery },
        })
      ).statusCode,
    ).toBe(401);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await call(t, 'POST', '/api/v1/auth/login/mfa', {
        body: { challenge: next, code: '000000' },
      });
    }
    const ended = await call(t, 'POST', '/api/v1/auth/login/mfa', {
      body: { challenge: next, code: recoveryCodes[1] ?? '' },
    });
    expect(ended.statusCode).toBe(401);
    expect(ended.json<{ error: { message: string } }>().error.message).toMatch(/expired/);
    expect(await auditActions({ actorUserId: actor.userId })).toEqual(
      expect.arrayContaining(['auth.mfa_enabled', 'auth.mfa_failed']),
    );
  });

  it('can be reset by the platform for someone who lost their codes, but not for an administrator', async () => {
    const admin = await signUp(t);
    await makePlatformAdmin(admin.userId);
    const actor = await signUp(t);
    const reset = (id: string, by: Actor) =>
      call(t, 'POST', `/api/v1/platform/users/${id}/reset-two-step`, { cookie: by.cookie });
    expect((await reset(actor.userId, admin)).statusCode).toBe(422);
    await enable(actor);
    expect((await reset(actor.userId, actor)).statusCode).toBe(403);
    expect((await reset(actor.userId, admin)).statusCode).toBe(200);
    expect(t.mailer.last(actor.email)?.subject).toContain('Two-step sign-in was turned off');
    // Signed out everywhere, and the password alone opens a new session.
    expect((await call(t, 'GET', '/api/v1/auth/me', { cookie: actor.cookie })).statusCode).toBe(
      401,
    );
    expect(sessionCookie(await login(actor))).toBeTruthy();

    const second = await signUp(t);
    await enable(second);
    await makePlatformAdmin(second.userId);
    expect((await reset(second.userId, admin)).statusCode).toBe(422);
  });

  it('expires a challenge after five minutes, and turns off only with the password and a code', async () => {
    const actor = await signUp(t);
    const { secret } = await enable(actor);
    const challenge = (await login(actor)).json<{ challenge: string }>().challenge;
    fixedNow = new Date(START.getTime() + 6 * 60_000);
    expect(
      (
        await call(t, 'POST', '/api/v1/auth/login/mfa', {
          body: { challenge, code: codeFor(secret) },
        })
      ).statusCode,
    ).toBe(401);

    expect(
      (
        await call(t, 'POST', '/api/v1/auth/mfa/disable', {
          cookie: actor.cookie,
          body: { password: 'wrong password here', code: codeFor(secret) },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await call(t, 'POST', '/api/v1/auth/mfa/disable', {
          cookie: actor.cookie,
          body: { password: STRONG_PASSWORD, code: codeFor(secret) },
        })
      ).statusCode,
    ).toBe(200);
    const plain = await login(actor);
    expect(plain.json<MeResponse>().user.mfaEnabled).toBe(false);
  });
});

describe('monitoring', () => {
  it('shows the platform every queue, and nobody else', async () => {
    const admin = await signUp(t);
    await makePlatformAdmin(admin.userId);
    const jobs = await call(t, 'GET', '/api/v1/platform/jobs', { cookie: admin.cookie });
    expect(jobs.statusCode).toBe(200);
    const names = jobs.json<{ items: Array<{ name: string }> }>().items.map((item) => item.name);
    expect(names).toEqual(
      expect.arrayContaining(['messaging.send', 'data.retention', 'review.request']),
    );
    const owner = await signUp(t);
    expect(
      (await call(t, 'GET', '/api/v1/platform/jobs', { cookie: owner.cookie })).statusCode,
    ).toBe(403);
  });

  it('says whether a worker is running, and puts dead jobs back in their queue', async () => {
    const admin = await signUp(t);
    await makePlatformAdmin(admin.userId);
    const owner = await signUp(t);
    const dead = 'identity.purge-expired.dead';
    await withAdmin(async (db) => {
      await db.query('delete from pgboss.job where name = $1', [dead]);
      await db.query("insert into pgboss.job (name, data) values ($1, '{}')", [dead]);
      await db.query("delete from pgboss.job where name = 'system.ping'");
    });
    const status = async () =>
      (await call(t, 'GET', '/api/v1/platform/jobs', { cookie: admin.cookie })).json<{
        items: Array<{ name: string; dead: number }>;
        worker: { running: boolean; lastSeenAt: string | null };
      }>();
    const before = await status();
    expect(before.worker).toEqual({ running: false, lastSeenAt: null });
    expect(before.items.find((q) => q.name === 'identity.purge-expired')?.dead).toBe(1);
    const ping = (at: Date) =>
      withAdmin((db) =>
        db.query(
          "insert into pgboss.job (name, data, state, completed_on) values ('system.ping', '{}', 'completed', $1)",
          [at],
        ),
      );
    await ping(new Date(fixedNow.getTime() - 10 * 60_000));
    expect((await status()).worker.running).toBe(false);
    await ping(new Date(fixedNow.getTime() - 60_000));
    expect((await status()).worker.running).toBe(true);

    const retry = (queue: string, by: Actor) =>
      call(t, 'POST', `/api/v1/platform/jobs/${queue}/retry`, { cookie: by.cookie });
    expect((await retry('identity.purge-expired', owner)).statusCode).toBe(403);
    expect((await retry('no.such.queue', admin)).statusCode).toBe(404);
    expect((await retry('identity.purge-expired', admin)).json()).toEqual({ retried: 1 });
    expect((await retry('identity.purge-expired', admin)).json()).toEqual({ retried: 0 });
    expect(t.pendingJobs.at(-1)).toMatchObject({ name: 'identity.purge-expired', data: {} });
  });

  it('serves metrics to the scraper with the token, by route pattern, without ids', async () => {
    const b = await signUp(t);
    await get(b, `/leads/${newId()}`);
    expect((await t.app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(401);
    const metrics = await t.app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: 'Bearer metrics-token-for-tests-0123456789abcdef' },
    });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).toContain(
      'quotering_http_requests_total{method="GET",route="/api/v1/t/:tenantId/leads/:leadId",status="4xx"}',
    );
    expect(metrics.body).toContain('quotering_jobs{queue="messaging.send",state="waiting"}');
    expect(metrics.body).toMatch(/quotering_worker_last_seen_timestamp_seconds \d+/);
    expect(metrics.body).not.toContain(b.tenantId);
  });
});

describe('found by the audit', () => {
  it('locks the second step after ten wrong codes, even across new sign-ins', async () => {
    const actor = await signUp(t);
    const setup = (await call(t, 'POST', '/api/v1/auth/mfa/setup', { cookie: actor.cookie })).json<{
      secret: string;
    }>();
    await call(t, 'POST', '/api/v1/auth/mfa/enable', {
      cookie: actor.cookie,
      body: { code: codeFor(setup.secret) },
    });
    fixedNow = new Date(START.getTime() + 60_000);
    const wrong = codeFor(setup.secret) === '000000' ? '111111' : '000000';
    const login = () =>
      call(t, 'POST', '/api/v1/auth/login', {
        body: { email: actor.email, password: STRONG_PASSWORD },
      });
    let last = '';
    // Two fresh challenges, five wrong codes each: ten in a row.
    for (let round = 0; round < 2; round += 1) {
      const challenge = (await login()).json<{ challenge: string }>().challenge;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await call(t, 'POST', '/api/v1/auth/login/mfa', {
          body: { challenge, code: wrong },
        });
        last = response.json<{ error: { message: string } }>().error.message;
      }
    }
    expect(last).toMatch(/Too many wrong codes/);
    // Even the right code is refused while locked.
    const challenge = (await login()).json<{ challenge: string }>().challenge;
    const refused = await call(t, 'POST', '/api/v1/auth/login/mfa', {
      body: { challenge, code: codeFor(setup.secret) },
    });
    expect(refused.statusCode).toBe(401);
    expect(await auditActions({ actorUserId: actor.userId })).toContain('auth.mfa_locked');
    // After the lock, the right code works again.
    fixedNow = new Date(START.getTime() + 17 * 60_000);
    const again = (await login()).json<{ challenge: string }>().challenge;
    expect(
      (
        await call(t, 'POST', '/api/v1/auth/login/mfa', {
          body: { challenge: again, code: codeFor(setup.secret) },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('counts a member turned back on against the seats', async () => {
    const b = await signUp(t);
    await setPlan(b, 'starter');
    const first = await addMember(t, b, 'dispatcher');
    for (let index = 0; index < 3; index += 1) await addMember(t, b, 'dispatcher');
    expect(
      (await send('PATCH', b, `/members/${first.membershipId}`, { status: 'disabled' })).statusCode,
    ).toBe(200);
    await addMember(t, b, 'dispatcher');
    const back = await send('PATCH', b, `/members/${first.membershipId}`, {
      status: 'active',
    });
    expect(back.statusCode).toBe(422);
  });

  it('sends nothing to outside systems once the plan leaves integrations out', async () => {
    const b = await signUp(t);
    await send('POST', b, '/webhooks', {
      url: 'https://hooks.example.com/in',
      events: ['lead.created'],
    });
    await setPlan(b, 'starter');
    await lead(b);
    const { dispatchOutboundEvents } = await import('@quotering/core');
    await dispatchOutboundEvents(t.app.integrations, [b.tenantId]);
    expect(await t.runJobs()).toEqual([]);
    expect(t.webhooks.calls).toHaveLength(0);
  });
});
/** The smallest valid PNG, 480 by 480, so it is not flagged as too small. */
function png(): Buffer {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(480, 8);
  ihdr.writeUInt32BE(480, 12);
  return Buffer.concat([header, ihdr, Buffer.alloc(16)]);
}
