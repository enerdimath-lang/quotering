import { recoverMissedCall, signStripeEvent } from '@quotering/core';
import { newId } from '@quotering/db';
import { withAdmin } from '@quotering/db/testing';
import type {
  AudiencePreview,
  Campaign,
  CampaignResults,
  Payment,
  QuoteDetail,
  ReportSummary,
  ReviewRequest,
  SendQuoteResponse,
} from '@quotering/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, signUp, type Actor, type TestApp } from './helpers';
import { auditActions, messagesOf, setBusinessForTest } from './support';

let t: TestApp;
// 10:00 on Monday 8 March 2027 in New York.
const START = new Date('2027-03-08T15:00:00Z');
let fixedNow = START;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const later = (ms: number) => new Date(START.getTime() + ms);

beforeAll(async () => {
  t = await createTestApp({ now: () => fixedNow });
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  fixedNow = START;
  t.sender.clear();
  t.pendingJobs.length = 0;
  t.stripe.calls.length = 0;
});

// Business numbers are unique across the whole database, and the test database keeps its rows
// between runs. Earlier runs started at a random place below 700,000, so this starts above it,
// from the clock: two runs would have to start 290,000 seconds apart to overlap.
let counter = 700000 + (Math.floor(Date.now() / 1000) % 290000);
const newPhone = () => `+1212${String(4000000 + (counter += 1)).padStart(7, '0')}`;
const newKey = () => `quote_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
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
  membershipId: string;
}

/** A live US business in New York with a number to text from. */
async function business(): Promise<Business> {
  const name = `Bright Plumbing ${Math.random().toString(36).slice(2, 8)}`;
  const owner = await signUp(t, { businessName: name });
  expect(
    (
      await send('PUT', owner, '/profile', {
        legalName: name,
        phone: '+14155550123',
        email: 'office@bright.example',
        website: null,
        industry: 'plumbing',
        country: 'US',
        timeZone: 'America/New_York',
        currency: 'USD',
      })
    ).statusCode,
  ).toBe(200);
  await setBusinessForTest(owner.tenantId, { mode: 'live' });
  expect(
    (
      await send('POST', owner, '/phone-numbers', {
        number: newPhone(),
        label: 'Main',
        forwardTo: newPhone(),
      })
    ).statusCode,
  ).toBe(201);
  const ids = await withAdmin(async (admin) => {
    const slug = await admin.query('select slug from tenants where id = $1', [owner.tenantId]);
    const membership = await admin.query('select id from memberships where tenant_id = $1', [
      owner.tenantId,
    ]);
    return {
      slug: (slug.rows[0] as { slug: string }).slug,
      membershipId: (membership.rows[0] as { id: string }).id,
    };
  });
  return { ...owner, ...ids };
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

async function marketingConsent(b: Actor, contactId: string, granted = true) {
  await withAdmin((admin) =>
    admin.query(
      "insert into consent_records (id, tenant_id, contact_id, purpose, granted, source) values ($1, $2, $3, 'marketing', $4, 'web_form')",
      [newId(), b.tenantId, contactId, granted],
    ),
  );
}

/** A quote for a new lead, sent and, when asked, accepted by the customer. */
async function quote(b: Business, cents: number, accept: boolean, leadOverrides = {}) {
  const customer = await lead(b, leadOverrides);
  const created = await send('POST', b, '/quotes', {
    leadId: customer.id,
    lines: [{ description: 'Work', quantity: 1, unitAmountCents: cents }],
    idempotencyKey: newKey(),
  });
  const detail = created.json<QuoteDetail>();
  const sent = (
    await send('POST', b, `/quotes/${detail.quote.id}/send`, {})
  ).json<SendQuoteResponse>();
  if (accept) {
    const decided = await call(t, 'POST', `/api/v1/public/b/${b.slug}/quote/decision`, {
      headers: { 'x-link-token': sent.link.split('/').at(-1) ?? '' },
      body: { decision: 'accept' },
    });
    expect(decided.statusCode).toBe(200);
  }
  return { quoteId: detail.quote.id, customer };
}

const STRIPE_KEY = `rk_test_${'A1'.repeat(12)}`;
const WEBHOOK_SECRET = `whsec_${'B2'.repeat(12)}`;
async function connectStripe(b: Actor) {
  const response = await send('PUT', b, '/payment-connection', {
    secretKey: STRIPE_KEY,
    webhookSecret: WEBHOOK_SECRET,
  });
  expect(response.statusCode).toBe(200);
  return response;
}

const notify = (tenantId: string, event: unknown, secret = WEBHOOK_SECRET, at = fixedNow) => {
  const body = JSON.stringify(event);
  return t.app.inject({
    method: 'POST',
    url: `/webhooks/stripe/${tenantId}`,
    headers: {
      'content-type': 'application/json',
      'stripe-signature': signStripeEvent(secret, body, at),
    },
    payload: body,
  });
};
const completed = (sessionId: string, amount: number, extra: Record<string, unknown> = {}) => ({
  id: `evt_${newId().replace(/-/g, '')}`,
  type: 'checkout.session.completed',
  data: {
    object: {
      object: 'checkout.session',
      id: sessionId,
      payment_status: 'paid',
      amount_total: amount,
      currency: 'usd',
      metadata: {},
      ...extra,
    },
  },
});

describe('payments', () => {
  it('keeps the Stripe key and secret encrypted and never returns them', async () => {
    const b = await business();
    const saved = await connectStripe(b);
    expect(saved.json()).toMatchObject({
      connected: true,
      keyHint: `rk_test_…${STRIPE_KEY.slice(-4)}`,
      liveMode: false,
      webhookUrl: `https://api.quotering.test/webhooks/stripe/${b.tenantId}`,
    });
    const read = await get(b, '/payment-connection');
    expect(read.body).not.toContain(STRIPE_KEY);
    expect(read.body).not.toContain(WEBHOOK_SECRET);
    const stored = await withAdmin(async (admin) => {
      const result = await admin.query(
        'select encrypted_secret_key, encrypted_webhook_secret from payment_connections where tenant_id = $1',
        [b.tenantId],
      );
      return JSON.stringify(result.rows);
    });
    expect(stored).not.toContain(STRIPE_KEY);
    expect(stored).not.toContain(WEBHOOK_SECRET);
    expect(
      (
        await send('PUT', b, '/payment-connection', {
          secretKey: 'pk_live_nothing_secret',
          webhookSecret: WEBHOOK_SECRET,
        })
      ).statusCode,
    ).toBe(422);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('payments.connected');
  });

  it('asks for payment of an accepted quote only, with one Stripe page per request', async () => {
    const b = await business();
    await connectStripe(b);
    const open = await quote(b, 25_000, false);
    expect((await send('POST', b, '/payments', { quoteId: open.quoteId })).statusCode).toBe(422);

    const accepted = await quote(b, 30_000, true);
    const response = await send('POST', b, '/payments', { quoteId: accepted.quoteId });
    expect(response.statusCode).toBe(200);
    const body = response.json<{ payment: Payment; delivery: string }>();
    expect(body.payment).toMatchObject({ amountCents: 30_000, currency: 'USD', status: 'pending' });
    expect(body.payment.url).toMatch(/^https:\/\/checkout\.stripe\.test\//);
    expect(body.delivery).toBe('queued');

    const [request] = t.stripe.calls;
    expect(request?.url).toBe('https://api.stripe.com/v1/checkout/sessions');
    expect(request?.headers.authorization).toBe(`Bearer ${STRIPE_KEY}`);
    expect(request?.headers['idempotency-key']).toBe(`quotering-payment-${body.payment.id}`);
    expect(Object.fromEntries(new URLSearchParams(request?.body))).toMatchObject({
      mode: 'payment',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': '30000',
      'metadata[payment_id]': body.payment.id,
      'metadata[tenant_id]': b.tenantId,
      success_url: `http://localhost:5173/p/${b.slug}/done`,
    });
    const texts = (await messagesOf(b.tenantId)).filter((m) => m.purpose === 'payment_request');
    expect(texts).toHaveLength(1);
    expect(texts[0]?.body).toContain(body.payment.url);

    // Asking again while the page is open reuses it.
    const again = (
      await send('POST', b, '/payments', { quoteId: accepted.quoteId, notify: false })
    ).json<{
      payment: Payment;
    }>();
    expect(again.payment.id).toBe(body.payment.id);
    expect(t.stripe.calls).toHaveLength(1);
  });

  it('refuses without a Stripe connection, and withdraws the request when Stripe refuses', async () => {
    const b = await business();
    const accepted = await quote(b, 30_000, true);
    expect((await send('POST', b, '/payments', { quoteId: accepted.quoteId })).statusCode).toBe(
      422,
    );
    await connectStripe(b);
    t.stripe.answers.push(401);
    const refused = await send('POST', b, '/payments', { quoteId: accepted.quoteId });
    expect(refused.statusCode).toBe(422);
    expect(refused.json<{ error: { message: string } }>().error.message).toMatch(
      /did not accept the key/,
    );
    expect(
      (await get(b, `/payments?quoteId=${accepted.quoteId}`)).json<{ items: Payment[] }>().items[0]
        ?.status,
    ).toBe('cancelled');
  });

  it('marks a payment paid only from a verified notification, once, and counts it in reports', async () => {
    const b = await business();
    await connectStripe(b);
    const accepted = await quote(b, 30_000, true);
    const { payment } = (await send('POST', b, '/payments', { quoteId: accepted.quoteId })).json<{
      payment: Payment;
    }>();
    const sessionId = await withAdmin(async (admin) => {
      const result = await admin.query('select provider_session_id from payments where id = $1', [
        payment.id,
      ]);
      return (result.rows[0] as { provider_session_id: string }).provider_session_id;
    });
    const status = async () =>
      (await get(b, `/payments?quoteId=${accepted.quoteId}`)).json<{ items: Payment[] }>().items[0]
        ?.status;

    const event = completed(sessionId, 30_000);
    const unsigned = await t.app.inject({
      method: 'POST',
      url: `/webhooks/stripe/${b.tenantId}`,
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify(event),
    });
    expect(unsigned.statusCode).toBe(400);
    expect((await notify(b.tenantId, event, `whsec_${'X9'.repeat(12)}`)).statusCode).toBe(400);
    expect((await notify(b.tenantId, event, WEBHOOK_SECRET, later(-10 * 60_000))).statusCode).toBe(
      400,
    );
    expect(await status()).toBe('pending');

    // A different amount is not a payment of this quote.
    expect((await notify(b.tenantId, completed(sessionId, 1))).statusCode).toBe(200);
    expect(await status()).toBe('pending');
    expect(await auditActions({ tenantId: b.tenantId })).toContain('payment.amount_mismatch');

    expect((await notify(b.tenantId, event)).statusCode).toBe(200);
    expect((await notify(b.tenantId, event)).statusCode).toBe(200);
    expect(await status()).toBe('paid');
    const timeline = await withAdmin(async (admin) => {
      const result = await admin.query(
        "select count(*)::int as n from timeline_events where tenant_id = $1 and type = 'payment_received'",
        [b.tenantId],
      );
      return (result.rows[0] as { n: number }).n;
    });
    expect(timeline).toBe(1);

    const summary = (
      await get(b, '/reports/summary?from=2027-03-08&to=2027-03-08')
    ).json<ReportSummary>();
    expect(summary.money.paid).toEqual({ cents: 30_000, count: 1 });
    expect((await send('POST', b, '/payments', { quoteId: accepted.quoteId })).statusCode).toBe(
      422,
    );
  });

  it('ignores a notification for another business or an unknown page, and names no business', async () => {
    const b = await business();
    const other = await business();
    await connectStripe(b);
    await connectStripe(other);
    const accepted = await quote(b, 30_000, true);
    await send('POST', b, '/payments', { quoteId: accepted.quoteId });
    const sessionId = await withAdmin(async (admin) => {
      const result = await admin.query(
        'select provider_session_id from payments where tenant_id = $1',
        [b.tenantId],
      );
      return (result.rows[0] as { provider_session_id: string }).provider_session_id;
    });
    // Signed for the other business, about this business's page: nothing changes here.
    expect((await notify(other.tenantId, completed(sessionId, 30_000))).statusCode).toBe(200);
    expect(
      (await get(b, `/payments?quoteId=${accepted.quoteId}`)).json<{ items: Payment[] }>().items[0]
        ?.status,
    ).toBe('pending');
    expect((await notify(newId(), completed(sessionId, 30_000))).statusCode).toBe(400);
    expect(
      (
        await t.app.inject({
          method: 'POST',
          url: '/webhooks/stripe/not-a-uuid',
          headers: { 'content-type': 'application/json' },
          payload: '{}',
        })
      ).statusCode,
    ).toBe(400);
  });

  it('reports what was paid as unknown until Stripe is connected', async () => {
    const b = await business();
    const summary = (
      await get(b, '/reports/summary?from=2027-03-08&to=2027-03-08')
    ).json<ReportSummary>();
    expect(summary.money.paid).toEqual({ cents: null, count: 0 });
    await connectStripe(b);
    const after = (
      await get(b, '/reports/summary?from=2027-03-08&to=2027-03-08')
    ).json<ReportSummary>();
    expect(after.money.paid).toEqual({ cents: 0, count: 0 });
  });
});

/** A visit that happened an hour ago, then closed as completed through the API. */
async function completedVisit(b: Business, contactId: string, leadId: string | null = null) {
  const id = newId();
  await withAdmin((admin) =>
    admin.query(
      `insert into appointments (id, tenant_id, contact_id, lead_id, technician_membership_id, status,
                                 starts_at, ends_at, time_zone, reminders_consent)
       values ($1, $2, $3, $4, $5, 'scheduled', $6, $7, 'America/New_York', true)`,
      [id, b.tenantId, contactId, leadId, b.membershipId, later(-2 * HOUR), later(-HOUR)],
    ),
  );
  const closed = await send('POST', b, `/appointments/${id}/outcome`, { outcome: 'completed' });
  expect(closed.statusCode).toBe(200);
  return id;
}

const REVIEW_URL = 'https://g.page/r/bright-plumbing/review';
async function enableReviews(b: Actor) {
  const saved = await send('PUT', b, '/review-settings', {
    enabled: true,
    reviewUrl: REVIEW_URL,
    delayHours: 2,
  });
  expect(saved.statusCode).toBe(200);
}

/** A review request that went out, then the job that sends its text. */
const ASKED = ['sent', 'sent'];

describe('review requests', () => {
  it('cannot be switched on without a review address', async () => {
    const b = await business();
    expect(
      (await send('PUT', b, '/review-settings', { enabled: true, reviewUrl: null, delayHours: 2 }))
        .statusCode,
    ).toBe(422);
    expect(
      (
        await send('PUT', b, '/review-settings', {
          enabled: true,
          reviewUrl: 'http://g.page/x',
          delayHours: 2,
        })
      ).statusCode,
    ).toBe(400);
  });

  it('asks every customer with a completed visit, after the chosen delay, whatever they said', async () => {
    const b = await business();
    await enableReviews(b);
    const unhappy = await lead(b, { name: 'Unhappy Customer' });
    const happy = await lead(b, { name: 'Happy Customer' });
    await completedVisit(b, unhappy.contactId, unhappy.id);
    expect(await t.runJobs()).toEqual([]);
    fixedNow = later(2 * HOUR);
    expect(await t.runJobs()).toEqual(ASKED);
    const [text] = (await messagesOf(b.tenantId)).filter((m) => m.purpose === 'review_request');
    expect(text?.body).toContain(REVIEW_URL);
    const token = /\/f\/[^/]+\/([A-Za-z0-9_-]+)/.exec(text?.body ?? '')?.[1] ?? '';

    // The unhappy customer gives the lowest rating. The review link is still offered to them.
    const page = `/api/v1/public/b/${b.slug}/feedback`;
    const before = await call(t, 'GET', page, { headers: { 'x-link-token': token } });
    expect(before.json()).toEqual({
      businessName: expect.any(String),
      reviewUrl: REVIEW_URL,
      answered: false,
    });
    const answered = await call(t, 'POST', page, {
      headers: { 'x-link-token': token },
      body: { rating: 1, comment: 'Arrived late' },
    });
    expect(answered.json()).toMatchObject({ reviewUrl: REVIEW_URL, answered: true });
    expect(
      (await call(t, 'POST', page, { headers: { 'x-link-token': token }, body: { rating: 5 } }))
        .statusCode,
    ).toBe(422);

    // A low rating from one customer changes nothing for the next.
    await completedVisit(b, happy.contactId, happy.id);
    fixedNow = later(5 * HOUR);
    expect(await t.runJobs()).toEqual(ASKED);
    const requests = (await get(b, '/review-requests')).json<{ items: ReviewRequest[] }>().items;
    expect(requests.map((r) => [r.contactName, r.status, r.rating])).toEqual([
      ['Happy Customer', 'sent', null],
      ['Unhappy Customer', 'sent', 1],
    ]);
  });

  it('waits for the morning when the time to ask falls at night', async () => {
    const b = await business();
    await enableReviews(b);
    const customer = await lead(b);
    fixedNow = later(10 * HOUR); // 20:00
    await completedVisit(b, customer.contactId, customer.id);
    fixedNow = later(12 * HOUR); // 22:00
    expect(await t.runJobs()).toEqual(['deferred']);
    fixedNow = later(21 * HOUR); // 07:00
    expect(await t.runJobs()).toEqual([]);
    fixedNow = later(22 * HOUR); // 08:00
    expect(await t.runJobs()).toEqual(ASKED);
  });

  it('asks the same customer at most once in 90 days, and only with their agreement', async () => {
    const b = await business();
    await enableReviews(b);
    const customer = await lead(b);
    await completedVisit(b, customer.contactId, customer.id);
    fixedNow = later(3 * HOUR);
    expect(await t.runJobs()).toEqual(ASKED);
    await completedVisit(b, customer.contactId, customer.id);
    fixedNow = later(6 * HOUR);
    expect(await t.runJobs()).toEqual(['skipped']);

    const noConsent = await lead(b, { name: 'No Consent', consent: false });
    await completedVisit(b, noConsent.contactId, noConsent.id);
    fixedNow = later(9 * HOUR);
    expect(await t.runJobs()).toEqual(['blocked']);
    const blocked = (await get(b, '/review-requests')).json<{ items: ReviewRequest[] }>().items[0];
    expect(blocked).toMatchObject({
      contactName: 'No Consent',
      status: 'blocked',
      blockedReason: 'no_consent',
    });
  });

  it('sends nothing while switched off, and the link opens nothing for another business', async () => {
    const b = await business();
    const customer = await lead(b);
    await completedVisit(b, customer.contactId, customer.id);
    fixedNow = later(3 * HOUR);
    expect(await t.runJobs()).toEqual(['skipped']);
    const other = await business();
    expect(
      (
        await call(t, 'GET', `/api/v1/public/b/${other.slug}/feedback`, {
          headers: { 'x-link-token': 'a'.repeat(43) },
        })
      ).statusCode,
    ).toBe(404);
  });
});

/** A customer whose quote was sent fifteen days ago and never answered. */
async function waitingCustomer(b: Business, options: { marketing?: boolean; name?: string } = {}) {
  fixedNow = later(-15 * DAY);
  const { customer } = await quote(b, 20_000, false, { name: options.name ?? 'Waiting Customer' });
  fixedNow = START;
  if (options.marketing !== false) await marketingConsent(b, customer.contactId);
  return customer;
}
const AUDIENCE = { kind: 'estimate_follow_up', daysSinceSent: 14 } as const;
async function campaign(b: Actor, overrides: Record<string, unknown> = {}) {
  const response = await send('POST', b, '/campaigns', {
    name: 'Spring follow-up',
    audience: AUDIENCE,
    message: 'Still thinking about that repair? We have time next week.',
    costCents: 9_000,
    ...overrides,
  });
  expect(response.statusCode).toBe(201);
  return response.json<Campaign>();
}

describe('campaigns', () => {
  it('reaches only customers who agreed to marketing, have not opted out and have a number', async () => {
    const b = await business();
    const agreed = await waitingCustomer(b, { name: 'Agreed Customer' });
    await waitingCustomer(b, { name: 'No Marketing', marketing: false });
    const optedOut = await waitingCustomer(b, { name: 'Opted Out' });
    const phone = await withAdmin(async (admin) => {
      const result = await admin.query(
        "select value from contact_identities where contact_id = $1 and kind = 'phone'",
        [optedOut.contactId],
      );
      return (result.rows[0] as { value: string }).value;
    });
    expect(
      (await send('POST', b, '/suppressions', { channel: 'sms', address: phone })).statusCode,
    ).toBe(201);

    const preview = (
      await send('POST', b, '/campaigns/preview', { audience: AUDIENCE })
    ).json<AudiencePreview>();
    expect(preview).toEqual({
      matching: 3,
      eligible: 1,
      excluded: { no_marketing_consent: 1, opted_out: 1, recently_contacted: 0, no_phone: 0 },
    });

    const draft = await campaign(b);
    const results = (
      await send('POST', b, `/campaigns/${draft.id}/send`, {})
    ).json<CampaignResults>();
    expect(results).toMatchObject({ recipients: 1, sent: 1, blocked: {} });
    const texts = (await messagesOf(b.tenantId)).filter((m) => m.purpose === 'marketing');
    expect(texts).toHaveLength(1);
    expect(texts[0]?.body).toBe(
      'Still thinking about that repair? We have time next week. Reply STOP to opt out.',
    );
    expect(agreed.contactId).toBeTruthy();
    expect((await send('POST', b, `/campaigns/${draft.id}/send`, {})).statusCode).toBe(422);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('campaign.sent');
  });

  it('stays a draft when test mode or the plan would stop it, and is sent once that is solved', async () => {
    const b = await business();
    await waitingCustomer(b);
    await waitingCustomer(b);
    const draft = await campaign(b);
    const trySend = () => send('POST', b, `/campaigns/${draft.id}/send`, {});
    const statusNow = async () =>
      (await get(b, `/campaigns/${draft.id}`)).json<CampaignResults>().campaign.status;
    const texts = async () =>
      (await messagesOf(b.tenantId)).filter((m) => m.purpose === 'marketing').length;

    await setBusinessForTest(b.tenantId, { mode: 'test' });
    const inTest = await trySend();
    expect(inTest.statusCode).toBe(422);
    expect(inTest.json()).toMatchObject({
      error: { message: expect.stringContaining('test mode') },
    });
    expect([await statusNow(), await texts()]).toEqual(['draft', 0]);
    await setBusinessForTest(b.tenantId, { mode: 'live' });

    // One message left on the plan and two customers to write to.
    const allowance = await withAdmin(async (admin) => {
      const conversation = await admin.query(
        'select id from conversations where tenant_id = $1 limit 1',
        [b.tenantId],
      );
      const usage = (await get(b, '/plan')).json<{
        limits: { messagesPerMonth: number };
        usage: { messagesThisMonth: number };
      }>();
      const fill = usage.limits.messagesPerMonth - usage.usage.messagesThisMonth - 1;
      await admin.query(
        `insert into messages (id, tenant_id, conversation_id, direction, author, purpose, body, status, created_at)
         select gen_random_uuid(), $1, $2, 'outbound', 'staff', 'conversation', 'filler', 'sent', $3
           from generate_series(1, $4::int)`,
        [b.tenantId, (conversation.rows[0] as { id: string }).id, START, fill],
      );
      return fill;
    });
    expect(allowance).toBeGreaterThan(0);
    const overPlan = await trySend();
    expect(overPlan.statusCode).toBe(422);
    expect(overPlan.json()).toMatchObject({
      error: { message: expect.stringContaining('needs 2 messages and your plan has 1 left') },
    });
    expect([await statusNow(), await texts()]).toEqual(['draft', 0]);

    await withAdmin((admin) =>
      admin.query("delete from messages where tenant_id = $1 and body = 'filler'", [b.tenantId]),
    );
    expect((await trySend()).json<CampaignResults>()).toMatchObject({ sent: 2, blocked: {} });
    expect(await statusNow()).toBe('sent');
  });

  it('leaves out customers who heard from a campaign in the last 30 days', async () => {
    const b = await business();
    await waitingCustomer(b);
    await send('POST', b, `/campaigns/${(await campaign(b)).id}/send`, {});
    // The first campaign's message is aged rather than the clock moved: sessions lapse after a week.
    const sentDaysAgo = (days: number) =>
      withAdmin((admin) =>
        admin.query('update campaign_recipients set created_at = $2 where tenant_id = $1', [
          b.tenantId,
          later(-days * DAY),
        ]),
      );
    const preview = async () =>
      (await send('POST', b, '/campaigns/preview', { audience: AUDIENCE })).json<AudiencePreview>();

    await sentDaysAgo(29);
    expect(await preview()).toMatchObject({ eligible: 0, excluded: { recently_contacted: 1 } });
    expect(
      (await send('POST', b, `/campaigns/${(await campaign(b)).id}/send`, {})).statusCode,
    ).toBe(422);
    await sentDaysAgo(31);
    expect(await preview()).toMatchObject({ eligible: 1, excluded: { recently_contacted: 0 } });
  });

  it('finds customers not seen for a while, and past customers of a service', async () => {
    const b = await business();
    const old = await lead(b, { name: 'Old Customer' });
    const recent = await lead(b, { name: 'Recent Customer' });
    await marketingConsent(b, old.contactId);
    await marketingConsent(b, recent.contactId);
    const insertVisit = (contactId: string, startsAt: Date) =>
      withAdmin((admin) =>
        admin.query(
          `insert into appointments (id, tenant_id, contact_id, technician_membership_id, status, starts_at, ends_at, time_zone)
           values ($1, $2, $3, $4, 'completed', $5, $6, 'America/New_York')`,
          [
            newId(),
            b.tenantId,
            contactId,
            b.membershipId,
            startsAt,
            new Date(startsAt.getTime() + HOUR),
          ],
        ),
      );
    await insertVisit(old.contactId, later(-400 * DAY));
    await insertVisit(recent.contactId, later(-20 * DAY));
    const reactivation = (
      await send('POST', b, '/campaigns/preview', {
        audience: { kind: 'reactivation', monthsSinceVisit: 12 },
      })
    ).json<AudiencePreview>();
    expect(reactivation).toMatchObject({ matching: 1, eligible: 1 });
    const seasonal = (
      await send('POST', b, '/campaigns/preview', {
        audience: { kind: 'seasonal', serviceId: null },
      })
    ).json<AudiencePreview>();
    expect(seasonal).toMatchObject({ matching: 2, eligible: 2 });
  });

  it('counts replies and bookings, and works out cost per booked job only from real numbers', async () => {
    const b = await business();
    const customer = await waitingCustomer(b);
    const draft = await campaign(b, { costCents: 9_000 });
    await send('POST', b, `/campaigns/${draft.id}/send`, {});
    const results = async () => (await get(b, `/campaigns/${draft.id}`)).json<CampaignResults>();
    expect(await results()).toMatchObject({
      replied: 0,
      booked: 0,
      costPerBookedCents: null,
      paidCents: null,
    });

    fixedNow = later(DAY);
    await withAdmin(async (admin) => {
      const conversation = await admin.query(
        'select id from conversations where tenant_id = $1 and contact_id = $2',
        [b.tenantId, customer.contactId],
      );
      await admin.query(
        "insert into messages (id, tenant_id, conversation_id, direction, author, body, status, created_at) values ($1, $2, $3, 'inbound', 'customer', 'Yes please', 'received', $4)",
        [newId(), b.tenantId, (conversation.rows[0] as { id: string }).id, fixedNow],
      );
      await admin.query(
        `insert into appointments (id, tenant_id, contact_id, technician_membership_id, status, starts_at, ends_at, time_zone, created_at)
         values ($1, $2, $3, $4, 'scheduled', $5, $6, 'America/New_York', $7)`,
        [
          newId(),
          b.tenantId,
          customer.contactId,
          b.membershipId,
          later(3 * DAY),
          later(3 * DAY + HOUR),
          fixedNow,
        ],
      );
    });
    expect(await results()).toMatchObject({ replied: 1, booked: 1, costPerBookedCents: 9_000 });

    const free = await campaign(b, { name: 'Free one', costCents: null });
    expect(
      (await get(b, `/campaigns/${free.id}`)).json<CampaignResults>().costPerBookedCents,
    ).toBeNull();
  });

  it('is written by owners and office managers, read by analysts, and closed to others', async () => {
    const b = await business();
    const draft = await campaign(b);
    const analyst = await addMember(t, b, 'analyst');
    const dispatcher = await addMember(t, b, 'dispatcher');
    expect((await get(b, '/campaigns', analyst)).statusCode).toBe(200);
    expect((await get(b, `/campaigns/${draft.id}`, analyst)).statusCode).toBe(200);
    expect((await send('POST', b, `/campaigns/${draft.id}/send`, {}, analyst)).statusCode).toBe(
      403,
    );
    expect(
      (await send('POST', b, '/campaigns/preview', { audience: AUDIENCE }, analyst)).statusCode,
    ).toBe(403);
    expect((await get(b, '/campaigns', dispatcher)).statusCode).toBe(403);
    const other = await business();
    expect((await get(other, `/campaigns/${draft.id}`)).statusCode).toBe(404);
    expect((await send('POST', other, `/campaigns/${draft.id}/send`, {})).statusCode).toBe(404);
  });
});

describe('call source attribution', () => {
  it('names the number a missed caller rang as the campaign of their lead', async () => {
    const b = await business();
    const tracked = newPhone();
    expect(
      (
        await send('POST', b, '/phone-numbers', {
          number: tracked,
          label: 'Spring flyer',
          forwardTo: newPhone(),
        })
      ).statusCode,
    ).toBe(201);
    const callId = newId();
    await withAdmin(async (admin) => {
      const number = await admin.query('select id from phone_numbers where number = $1', [tracked]);
      await admin.query(
        `insert into calls (id, tenant_id, phone_number_id, provider, provider_call_id, from_number, to_number, status, started_at)
         values ($1, $2, $3, 'twilio', $4, $5, $6, 'missed', $7)`,
        [
          callId,
          b.tenantId,
          (number.rows[0] as { id: string }).id,
          `CA${callId}`,
          newPhone(),
          tracked,
          fixedNow,
        ],
      );
    });
    await recoverMissedCall(t.app.messaging, { tenantId: b.tenantId, callId });
    const utm = await withAdmin(async (admin) => {
      const result = await admin.query(
        'select l.utm from leads l join calls c on c.lead_id = l.id where c.id = $1',
        [callId],
      );
      return (result.rows[0] as { utm: { campaign: string | null } }).utm;
    });
    expect(utm.campaign).toBe('Spring flyer');
    const summary = (
      await get(b, '/reports/summary?from=2027-03-08&to=2027-03-08')
    ).json<ReportSummary>();
    expect(summary.campaigns).toEqual([{ campaign: 'Spring flyer', leads: 1, booked: 0 }]);
  });
});
