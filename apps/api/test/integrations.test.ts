import { createHash, createHmac } from 'node:crypto';
import { CrmError, deliverWebhook, dispatchOutboundEvents } from '@quotering/core';
import { withAdmin } from '@quotering/db/testing';
import type {
  ApiKey,
  IntegrationConnection,
  QuoteDetail,
  SendQuoteResponse,
  SyncRecord,
  WebhookDelivery,
} from '@quotering/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, signUp, type Actor, type TestApp } from './helpers';
import { auditActions, setBusinessForTest, setTenantStatusForTest } from './support';

let t: TestApp;
const START = new Date('2027-03-08T15:00:00Z');
let fixedNow = START;
const MINUTE = 60_000;

beforeAll(async () => {
  t = await createTestApp({ now: () => fixedNow });
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  fixedNow = START;
  t.sender.clear();
  t.crm.clear();
  t.webhooks.calls.length = 0;
  t.webhooks.answers.length = 0;
  t.pendingJobs.length = 0;
});

// Business numbers are unique across the whole database, and the test database keeps its rows
// between runs. Earlier runs started at a random place below 700,000, so this starts above it,
// from the clock: two runs would have to start 290,000 seconds apart to overlap.
let counter = 700000 + (Math.floor(Date.now() / 1000) % 290000);
const newPhone = () => `+1212${String(3000000 + (counter += 1)).padStart(7, '0')}`;

const api = (actor: Actor) => `/api/v1/t/${actor.tenantId}`;
const get = (owner: Actor, path: string, as: Actor = owner) =>
  call(t, 'GET', `${api(owner)}${path}`, { cookie: as.cookie });
const send = (
  method: 'POST' | 'PUT' | 'DELETE',
  owner: Actor,
  path: string,
  body?: unknown,
  as: Actor = owner,
) => call(t, method, `${api(owner)}${path}`, { cookie: as.cookie, body });

interface Business extends Actor {
  slug: string;
}

async function business(mode: 'live' | 'test' = 'live'): Promise<Business> {
  const name = `Bright Plumbing ${Math.random().toString(36).slice(2, 8)}`;
  const owner = await signUp(t, { businessName: name });
  const profile = await send('PUT', owner, '/profile', {
    legalName: name,
    phone: '+14155550123',
    email: 'office@bright.example',
    website: null,
    industry: 'plumbing',
    country: 'US',
    timeZone: 'America/New_York',
    currency: 'USD',
  });
  expect(profile.statusCode).toBe(200);
  await setBusinessForTest(owner.tenantId, { mode });
  const slug = await withAdmin(async (admin) => {
    const result = await admin.query('select slug from tenants where id = $1', [owner.tenantId]);
    return (result.rows[0] as { slug: string }).slug;
  });
  return { ...owner, slug };
}

async function lead(b: Actor, overrides: Record<string, unknown> = {}) {
  const response = await send('POST', b, '/leads', {
    name: 'Casey Customer',
    phone: newPhone(),
    source: 'phone',
    postalCode: '10001',
    message: 'Kitchen tap is leaking',
    consent: true,
    ...overrides,
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ lead: { id: string; contactId: string } }>().lead;
}

/** Hands recorded events on, for these businesses only, then runs the jobs that creates. */
async function dispatch(...businesses: Actor[]) {
  await dispatchOutboundEvents(
    t.app.integrations,
    businesses.map((b) => b.tenantId),
  );
  return t.runJobs();
}

async function connect(b: Actor) {
  const started = await send('POST', b, '/integrations/jobber/connect', {});
  expect(started.statusCode).toBe(200);
  const state = new URL(started.json<{ url: string }>().url).searchParams.get('state') ?? '';
  const back = await call(
    t,
    'GET',
    `/api/v1/integrations/jobber/callback?state=${encodeURIComponent(state)}&code=granted`,
    { cookie: b.cookie },
  );
  expect(back.statusCode).toBe(302);
  return { state, back };
}

const jobberOf = async (b: Actor) =>
  (await get(b, '/integrations')).json<{ items: IntegrationConnection[] }>().items[0];
const recordsOf = async (b: Actor, status = '') =>
  (await get(b, `/integrations/sync-records${status ? `?status=${status}` : ''}`)).json<{
    items: SyncRecord[];
  }>().items;

describe('connecting Jobber', () => {
  it('connects through a one-time link and never hands the credentials back', async () => {
    const b = await business();
    expect(await jobberOf(b)).toMatchObject({
      provider: 'jobber',
      available: true,
      status: 'not_connected',
      account: null,
    });

    const { state, back } = await connect(b);
    expect(back.headers.location).toBe(
      `http://localhost:5173/t/${b.tenantId}/integrations?jobber=connected`,
    );
    const connection = await jobberOf(b);
    expect(connection).toMatchObject({
      status: 'connected',
      account: 'Acme (mock)',
      connectedByName: 'Olivia Owner',
      capabilities: { clients: true, requests: true },
    });
    const listed = await get(b, '/integrations');
    expect(listed.body).not.toMatch(/refresh-|access-granted|encrypted/);

    const stored = await withAdmin(async (admin) => {
      const result = await admin.query(
        'select encrypted_tokens from integration_connections where tenant_id = $1',
        [b.tenantId],
      );
      return (result.rows[0] as { encrypted_tokens: string }).encrypted_tokens;
    });
    expect(stored).toMatch(/^v1:/);
    expect(stored).not.toContain('refresh-granted');

    // The same link a second time does nothing.
    const again = await call(
      t,
      'GET',
      `/api/v1/integrations/jobber/callback?state=${encodeURIComponent(state)}&code=granted`,
      { cookie: b.cookie },
    );
    expect(again.headers.location).toContain('jobber=failed');
    expect(await auditActions({ tenantId: b.tenantId })).toContain('integration.connected');
  });

  it('refuses a link for another business, without a session, or after ten minutes', async () => {
    const b = await business();
    const other = await business();
    const started = await send('POST', b, '/integrations/jobber/connect', {});
    const state = new URL(started.json<{ url: string }>().url).searchParams.get('state') ?? '';
    const path = `/api/v1/integrations/jobber/callback?state=${encodeURIComponent(state)}&code=granted`;

    expect((await call(t, 'GET', path)).statusCode).toBe(401);
    expect((await call(t, 'GET', path, { cookie: other.cookie })).headers.location).not.toContain(
      'connected',
    );
    fixedNow = new Date(START.getTime() + 11 * MINUTE);
    expect((await call(t, 'GET', path, { cookie: b.cookie })).headers.location).toContain(
      'jobber=failed',
    );
    expect((await jobberOf(b))?.status).toBe('connecting');
  });

  it('disconnects, and leaves what was copied where it is', async () => {
    const b = await business();
    await connect(b);
    expect((await send('DELETE', b, '/integrations/jobber')).statusCode).toBe(200);
    expect((await jobberOf(b))?.status).toBe('not_connected');
    expect(await auditActions({ tenantId: b.tenantId })).toContain('integration.disconnected');
  });
});

describe('copying leads', () => {
  it('copies a new lead as a client and a request, and a repeat customer to the same client', async () => {
    const b = await business();
    await connect(b);
    const phone = newPhone();
    await lead(b, { phone, name: 'Casey Q Customer' });
    expect(await dispatch(b)).toEqual(['synced']);
    expect([...t.crm.clients.values()]).toEqual([
      { firstName: 'Casey', lastName: 'Q Customer', phone, email: null },
    ]);
    expect([...t.crm.requests.values()]).toEqual([
      expect.objectContaining({
        title: 'New request from QuoteRing',
        details: expect.stringContaining('Kitchen tap'),
      }),
    ]);

    await lead(b, { phone, message: 'Now the bathroom' });
    expect(await dispatch(b)).toEqual(['synced']);
    expect(t.crm.clients.size).toBe(1);
    expect(t.crm.requests.size).toBe(2);
    const records = await recordsOf(b);
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.status === 'synced' && record.hasExternalId)).toBe(
      true,
    );
    expect((await jobberOf(b))?.lastSyncedAt).toBe(START.toISOString());
  });

  it('does not copy test leads, or anything while not connected', async () => {
    const testing = await business('test');
    await connect(testing);
    await lead(testing);
    const unconnected = await business();
    await lead(unconnected);
    expect(await dispatch(testing, unconnected)).toEqual([]);
    expect(t.crm.requests.size).toBe(0);
    expect(await recordsOf(testing)).toEqual([]);
  });

  it('hands each event on once, however often dispatch runs', async () => {
    const b = await business();
    await connect(b);
    await lead(b);
    await Promise.all([
      dispatchOutboundEvents(t.app.integrations, [b.tenantId]),
      dispatchOutboundEvents(t.app.integrations, [b.tenantId]),
    ]);
    await dispatchOutboundEvents(t.app.integrations, [b.tenantId]);
    expect(await t.runJobs()).toEqual(['synced']);
    expect(t.crm.requests.size).toBe(1);
  });

  it('shows a failure with its reason, and sending again makes no second copy', async () => {
    const b = await business();
    await connect(b);
    // The client is made, then the request is refused.
    t.crm.failures.push(
      null,
      new CrmError('Jobber did not accept the request (title)', { retryable: false }),
    );
    await lead(b);
    expect(await dispatch(b)).toEqual(['failed']);
    const [failed] = await recordsOf(b, 'failed');
    expect(failed).toMatchObject({
      status: 'failed',
      label: 'Casey Customer',
      attempts: 1,
      hasExternalId: false,
      lastError: 'Jobber did not accept the request (title)',
    });
    expect((await jobberOf(b))?.failed).toBe(1);

    expect(
      (await send('POST', b, `/integrations/sync-records/${failed?.id}/retry`, {})).statusCode,
    ).toBe(200);
    expect(await t.runJobs()).toEqual(['synced']);
    expect(t.crm.clients.size).toBe(1);
    expect(t.crm.requests.size).toBe(1);
    expect((await recordsOf(b))[0]).toMatchObject({ status: 'synced', lastError: null });

    // A record that is not failed cannot be sent again.
    expect(
      (await send('POST', b, `/integrations/sync-records/${failed?.id}/retry`, {})).statusCode,
    ).toBe(404);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('integration.retried');
  });

  it('waits and tries again when Jobber is busy, and gives up only after the last attempt', async () => {
    const b = await business();
    await connect(b);
    t.crm.failures.push(
      new CrmError('Jobber is being asked too often', { retryable: true, rateLimited: true }),
    );
    await lead(b);
    await dispatchOutboundEvents(t.app.integrations, [b.tenantId]);
    await expect(t.runJobs()).rejects.toThrow('asked too often');
    expect((await recordsOf(b))[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      lastError: 'Jobber is being asked too often',
    });
  });

  it('replaces the access token before it runs out, using the rotated refresh token', async () => {
    const b = await business();
    await connect(b);
    await lead(b);
    await dispatch(b);
    expect(t.crm.refreshes).toBe(0);

    fixedNow = new Date(START.getTime() + 56 * MINUTE);
    await lead(b);
    await dispatch(b);
    expect(t.crm.refreshes).toBe(1);
    await lead(b);
    await dispatch(b);
    expect(t.crm.refreshes).toBe(1);

    fixedNow = new Date(START.getTime() + 2 * 56 * MINUTE);
    await lead(b);
    expect(await dispatch(b)).toEqual(['synced']);
    expect(t.crm.refreshes).toBe(2);
  });

  it('marks the connection broken when Jobber no longer accepts it', async () => {
    const b = await business();
    await connect(b);
    t.crm.validRefreshTokens.clear();
    fixedNow = new Date(START.getTime() + 60 * MINUTE);
    await lead(b);
    expect(await dispatch(b)).toEqual(['failed']);
    expect(await jobberOf(b)).toMatchObject({
      status: 'broken',
      problem: 'The connection stopped working. Connect again.',
    });
    expect((await recordsOf(b, 'failed'))[0]?.lastError).toBe('The connection is no longer valid');
    expect(await auditActions({ tenantId: b.tenantId })).toContain('integration.broken');
  });
});

const secretOf = (b: Actor) =>
  withAdmin(async (admin) => {
    const result = await admin.query(
      'select encrypted_secret from webhook_endpoints where tenant_id = $1',
      [b.tenantId],
    );
    return result.rows.map((row: { encrypted_secret: string }) => row.encrypted_secret);
  });

describe('webhooks', () => {
  it('returns the signing secret once and keeps it encrypted', async () => {
    const b = await business();
    const created = await send('POST', b, '/webhooks', {
      url: 'https://hooks.example.com/quotering',
      events: ['lead.created'],
    });
    expect(created.statusCode).toBe(201);
    const { secret, endpoint } = created.json<{ secret: string; endpoint: { id: string } }>();
    expect(secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    const listed = await get(b, '/webhooks');
    expect(listed.json<{ items: unknown[] }>().items).toHaveLength(1);
    expect(listed.body).not.toContain(secret);
    expect(await secretOf(b)).toEqual([expect.stringMatching(/^v1:/)]);
    expect((await secretOf(b))[0]).not.toContain(secret);
    expect(endpoint.id).toBeTruthy();
  });

  it('refuses addresses that are not public https hosts', async () => {
    const b = await business();
    for (const url of [
      'http://hooks.example.com/in',
      'https://localhost/in',
      'https://127.0.0.1/in',
      'https://[::1]/in',
      'https://user:pass@hooks.example.com/in',
      'https://intranet/in',
      'https://printer.local/in',
      'ftp://hooks.example.com',
    ]) {
      expect(
        (await send('POST', b, '/webhooks', { url, events: ['lead.created'] })).statusCode,
        url,
      ).toBe(400);
    }
    expect(
      (await send('POST', b, '/webhooks', { url: 'https://a.example.com', events: [] })).statusCode,
    ).toBe(400);
  });

  it('sends a signed notification with ids only, once per event, and only for chosen events', async () => {
    const b = await business();
    const { secret } = (
      await send('POST', b, '/webhooks', {
        url: 'https://hooks.example.com/in',
        events: ['lead.created'],
      })
    ).json<{ secret: string }>();
    await send('POST', b, '/webhooks', {
      url: 'https://other.example.com/in',
      events: ['quote.accepted'],
    });
    const created = await lead(b, { name: 'Private Person', email: 'private@example.com' });

    expect(await dispatch(b)).toEqual(['delivered']);
    await dispatch(b);
    expect(t.webhooks.calls).toHaveLength(1);
    const [sent] = t.webhooks.calls;
    expect(sent?.url).toBe('https://hooks.example.com/in');
    const body = JSON.parse(sent?.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({
      type: 'lead.created',
      createdAt: START.toISOString(),
      data: { leadId: created.id, source: 'phone', status: 'new', test: false },
    });
    expect(sent?.body).not.toMatch(/Private Person|private@example.com|\+1212/);

    const header = sent?.headers['quotering-signature'] ?? '';
    const [, seconds, digest] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header) ?? [];
    expect(Number(seconds)).toBe(START.getTime() / 1000);
    expect(digest).toBe(
      createHmac('sha256', secret).update(`${seconds}.${sent?.body}`).digest('hex'),
    );
    expect(sent?.headers['quotering-event']).toBe('lead.created');
  });

  it('tries again after a refusal, marks failure after the last attempt, and can be sent again by hand', async () => {
    const b = await business();
    const { endpoint } = (
      await send('POST', b, '/webhooks', {
        url: 'https://hooks.example.com/in',
        events: ['lead.created'],
      })
    ).json<{ endpoint: { id: string } }>();
    await lead(b);
    t.webhooks.answers.push(500, new Error('connection reset'), 503);
    await dispatchOutboundEvents(t.app.integrations, [b.tenantId]);
    await expect(t.runJobs()).rejects.toThrow('answered 500');
    const deliveries = async () =>
      (await get(b, `/webhooks/${endpoint.id}/deliveries`)).json<{ items: WebhookDelivery[] }>()
        .items;
    const [first] = await deliveries();
    expect(first).toMatchObject({ status: 'pending', attempts: 1, responseStatus: 500 });

    const job = { tenantId: b.tenantId, deliveryId: first?.id ?? '' };
    await expect(deliverWebhook(t.app.integrations, job)).rejects.toThrow('could not be reached');
    expect(await deliverWebhook(t.app.integrations, job, { lastAttempt: true })).toBe('failed');
    expect((await deliveries())[0]).toMatchObject({
      status: 'failed',
      attempts: 3,
      lastError: 'The receiver answered 503',
    });

    expect((await send('POST', b, `/webhook-deliveries/${first?.id}/retry`, {})).statusCode).toBe(
      200,
    );
    expect(await t.runJobs()).toEqual(['delivered']);
    expect((await deliveries())[0]).toMatchObject({ status: 'delivered', responseStatus: 200 });
    // Every attempt carried the same delivery id, so a receiver can drop repeats.
    expect(new Set(t.webhooks.calls.map((c) => c.headers['quotering-delivery'])).size).toBe(1);
    const [listed] = (await get(b, '/webhooks')).json<{ items: Array<{ lastStatus: string }> }>()
      .items;
    expect(listed?.lastStatus).toBe('delivered');
  });

  it('never contacts an address that resolves to a private network', async () => {
    const b = await business();
    await send('POST', b, '/webhooks', {
      url: 'https://private.example.com/in',
      events: ['lead.created'],
    });
    await lead(b);
    expect(await dispatch(b)).toEqual(['failed']);
    expect(t.webhooks.calls).toHaveLength(0);
  });

  it('announces a quote the customer accepted', async () => {
    const b = await business();
    await send('POST', b, '/webhooks', {
      url: 'https://hooks.example.com/in',
      events: ['quote.accepted'],
    });
    const created = await send('POST', b, '/quotes', {
      leadId: (await lead(b)).id,
      lines: [{ description: 'Work', quantity: 1, unitAmountCents: 30_000 }],
      idempotencyKey: `quote_${Math.random().toString(36).slice(2)}abc`,
    });
    const quote = created.json<QuoteDetail>().quote;
    const sent = (await send('POST', b, `/quotes/${quote.id}/send`, {})).json<SendQuoteResponse>();
    await call(t, 'POST', `/api/v1/public/b/${b.slug}/quote/decision`, {
      headers: { 'x-link-token': sent.link.split('/').at(-1) ?? '' },
      body: { decision: 'accept' },
    });
    await dispatchOutboundEvents(t.app.integrations, [b.tenantId]);
    expect((await t.runJobs()).filter((outcome) => outcome === 'delivered')).toHaveLength(1);
    const body = JSON.parse(t.webhooks.calls[0]?.body ?? '{}') as { type: string; data: unknown };
    expect(body).toMatchObject({
      type: 'quote.accepted',
      data: { quoteId: quote.id, number: 1, totalCents: 30_000, currency: 'USD' },
    });
  });
});

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
async function newKey(b: Actor, scopes: string[]) {
  const response = await send('POST', b, '/api-keys', { name: 'Office server', scopes });
  expect(response.statusCode).toBe(201);
  return response.json<{ key: ApiKey; secret: string }>();
}

describe('API keys and the public API', () => {
  it('shows a key once and keeps only its hash', async () => {
    const b = await business();
    const { key, secret } = await newKey(b, ['leads:read']);
    expect(secret).toMatch(/^qr_live_[A-Za-z0-9_-]{43}$/);
    expect(key).toMatchObject({
      prefix: secret.slice(0, 12),
      scopes: ['leads:read'],
      revokedAt: null,
    });
    const listed = await get(b, '/api-keys');
    expect(listed.body).not.toContain(secret);
    const stored = await withAdmin(async (admin) => {
      const result = await admin.query('select key_hash from api_keys where id = $1', [key.id]);
      return (result.rows[0] as { key_hash: string }).key_hash;
    });
    expect(stored).toBe(createHash('sha256').update(secret).digest('hex'));
    expect(await auditActions({ tenantId: b.tenantId })).toContain('api_key.created');
  });

  it('lists only the key’s own business’s real leads, without contact details, a page at a time', async () => {
    const b = await business();
    const other = await business();
    await lead(b, { name: 'First Customer', email: 'first@example.com' });
    fixedNow = new Date(START.getTime() + MINUTE);
    const second = await lead(b, { name: 'Second Customer' });
    const testLead = await lead(b, { name: 'Test Customer' });
    await withAdmin((admin) =>
      admin.query('update leads set is_test = true where id = $1', [testLead.id]),
    );
    await lead(other, { name: 'Someone Else' });
    const { secret } = await newKey(b, ['leads:read']);

    const page = await call(t, 'GET', '/api/v1/ext/leads?limit=1', { headers: bearer(secret) });
    expect(page.statusCode).toBe(200);
    const body = page.json<{ items: Array<Record<string, unknown>>; nextCursor: string | null }>();
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({
      id: second.id,
      customerName: 'Second Customer',
      status: 'new',
    });
    expect(Object.keys(body.items[0] ?? {})).not.toContain('phone');
    const rest = await call(t, 'GET', `/api/v1/ext/leads?limit=10&cursor=${body.nextCursor}`, {
      headers: bearer(secret),
    });
    const names = rest
      .json<{ items: Array<{ customerName: string }> }>()
      .items.map((i) => i.customerName);
    expect(names).toEqual(['First Customer']);
    expect(rest.body).not.toMatch(/Someone Else|Test Customer|first@example.com/);
    expect(
      (await call(t, 'GET', '/api/v1/ext/leads?cursor=bad!', { headers: bearer(secret) }))
        .statusCode,
    ).not.toBe(200);
  });

  it('adds a lead once per idempotency key, without a CSRF header, and only with consent', async () => {
    const b = await business();
    const { secret } = await newKey(b, ['leads:write']);
    const body = {
      name: 'Api Customer',
      phone: newPhone(),
      message: 'From our website',
      consent: true,
    };
    const first = await t.app.inject({
      method: 'POST',
      url: '/api/v1/ext/leads',
      headers: { ...bearer(secret), 'idempotency-key': 'order-12345' },
      payload: body,
    });
    expect(first.statusCode).toBe(201);
    const again = await t.app.inject({
      method: 'POST',
      url: '/api/v1/ext/leads',
      headers: { ...bearer(secret), 'idempotency-key': 'order-12345' },
      payload: body,
    });
    expect(again.statusCode).toBe(200);
    expect(again.json<{ id: string }>().id).toBe(first.json<{ id: string }>().id);
    expect(first.json()).toMatchObject({ source: 'other', customerName: 'Api Customer' });

    const noConsent = await t.app.inject({
      method: 'POST',
      url: '/api/v1/ext/leads',
      headers: bearer(secret),
      payload: { ...body, consent: false },
    });
    expect(noConsent.statusCode).toBe(400);
    const consent = await withAdmin(async (admin) => {
      const result = await admin.query(
        "select source from consent_records where tenant_id = $1 and purpose = 'contact'",
        [b.tenantId],
      );
      return result.rows.map((row: { source: string }) => row.source);
    });
    expect(consent).toEqual(['api']);
  });

  it('refuses a missing, malformed, unknown, revoked or out-of-scope key', async () => {
    const b = await business();
    const reader = await newKey(b, ['leads:read']);
    const list = (headers: Record<string, string>) =>
      call(t, 'GET', '/api/v1/ext/leads', { headers });
    expect((await list({})).statusCode).toBe(401);
    expect((await list({ authorization: 'Bearer nope' })).statusCode).toBe(401);
    expect((await list({ authorization: `Bearer qr_live_${'x'.repeat(43)}` })).statusCode).toBe(
      401,
    );
    expect((await list({ authorization: reader.secret })).statusCode).toBe(401);
    // A signed-in person's session does not open the public API.
    expect((await call(t, 'GET', '/api/v1/ext/leads', { cookie: b.cookie })).statusCode).toBe(401);

    const write = await t.app.inject({
      method: 'POST',
      url: '/api/v1/ext/leads',
      headers: bearer(reader.secret),
      payload: { name: 'X Y', phone: newPhone(), consent: true },
    });
    expect(write.statusCode).toBe(403);

    expect((await send('DELETE', b, `/api-keys/${reader.key.id}`)).statusCode).toBe(200);
    expect((await list(bearer(reader.secret))).statusCode).toBe(401);
    expect((await send('DELETE', b, `/api-keys/${reader.key.id}`)).statusCode).toBe(404);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('api_key.revoked');
  });

  it('stops working for a suspended business', async () => {
    const b = await business();
    const { secret } = await newKey(b, ['leads:read']);
    expect(
      (await call(t, 'GET', '/api/v1/ext/leads', { headers: bearer(secret) })).statusCode,
    ).toBe(200);
    await setTenantStatusForTest(b.tenantId, 'suspended');
    expect(
      (await call(t, 'GET', '/api/v1/ext/leads', { headers: bearer(secret) })).statusCode,
    ).toBe(401);
  });
});

describe('access', () => {
  it('is for owners and office managers; other roles get 403', async () => {
    const b = await business();
    const admin = await addMember(t, b, 'admin');
    expect((await get(b, '/integrations', admin)).statusCode).toBe(200);
    expect(
      (await send('POST', b, '/api-keys', { name: 'Admin key', scopes: ['leads:read'] }, admin))
        .statusCode,
    ).toBe(201);
    for (const role of ['dispatcher', 'technician', 'analyst'] as const) {
      const member = await addMember(t, b, role);
      for (const path of [
        '/integrations',
        '/webhooks',
        '/api-keys',
        '/integrations/sync-records',
      ]) {
        expect((await get(b, path, member)).statusCode, `${role} ${path}`).toBe(403);
      }
      expect((await send('POST', b, '/integrations/jobber/connect', {}, member)).statusCode).toBe(
        403,
      );
      expect(
        (
          await send(
            'POST',
            b,
            '/webhooks',
            { url: 'https://a.example.com/x', events: ['lead.created'] },
            member,
          )
        ).statusCode,
      ).toBe(403);
    }
  });

  it('shows one business nothing of another, also when naming its records', async () => {
    const mine = await business();
    const theirs = await business();
    await connect(theirs);
    t.crm.failures.push(new CrmError('Refused', { retryable: false }));
    await lead(theirs);
    await dispatch(theirs);
    const [record] = await recordsOf(theirs);
    const { endpoint } = (
      await send('POST', theirs, '/webhooks', {
        url: 'https://hooks.example.com/in',
        events: ['lead.created'],
      })
    ).json<{ endpoint: { id: string } }>();
    const { key } = await newKey(theirs, ['leads:read']);

    for (const path of ['/integrations', '/webhooks', '/api-keys', '/integrations/sync-records']) {
      expect((await get(theirs, path, mine)).statusCode).toBe(404);
    }
    expect(await recordsOf(mine)).toEqual([]);
    expect(
      (await send('POST', mine, `/integrations/sync-records/${record?.id}/retry`, {})).statusCode,
    ).toBe(404);
    expect((await get(mine, `/webhooks/${endpoint.id}/deliveries`)).statusCode).toBe(404);
    expect((await send('DELETE', mine, `/webhooks/${endpoint.id}`)).statusCode).toBe(404);
    expect((await send('DELETE', mine, `/api-keys/${key.id}`)).statusCode).toBe(404);
    expect(
      (await get(theirs, '/api-keys')).json<{ items: ApiKey[] }>().items[0]?.revokedAt,
    ).toBeNull();
  });
});
