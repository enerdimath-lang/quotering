import { signStripeEvent, twilioSignature } from '@quotering/core';
import { newId } from '@quotering/db';
import { withAdmin } from '@quotering/db/testing';
import type {
  ConversationDetail,
  Duplicate,
  LeadRelated,
  Payment,
  PhoneNumber,
  QuoteDetail,
} from '@quotering/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addMember,
  call,
  createTestApp,
  signUp,
  TEST_TWILIO_TOKEN,
  type Actor,
  type TestApp,
} from './helpers';
import { auditActions, makePlatformAdmin, messagesOf, setBusinessForTest } from './support';

/** Money, records and access that must not go wrong quietly. */

let t: TestApp;
/** Monday 8 March 2027, 10:00 in New York. */
const START = new Date('2027-03-08T15:00:00Z');
let fixedNow = START;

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
  t.stripe.during = undefined;
  t.numbersWait = false;
});

// Business numbers are unique across the whole database, and the test database keeps its rows
// between runs. Earlier runs started at a random place below 700,000, so this starts above it,
// from the clock: two runs would have to start 290,000 seconds apart to overlap.
let counter = 700000 + (Math.floor(Date.now() / 1000) % 290000);
const newPhone = () => `+1212${String(6000000 + (counter += 1)).padStart(7, '0')}`;
const newKey = () => `safe_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
const send = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', b: Actor, path: string, body?: unknown) =>
  call(t, method, `/api/v1/t/${b.tenantId}${path}`, { cookie: b.cookie, body });
const rows = <T>(sql: string, values: unknown[]) =>
  withAdmin(async (admin) => (await admin.query(sql, values)).rows as T[]);

async function business() {
  const owner = await signUp(t, {
    businessName: `Safe Plumbing ${Math.random().toString(36).slice(2, 8)}`,
  });
  await setBusinessForTest(owner.tenantId, {
    mode: 'live',
    country: 'US',
    timeZone: 'America/New_York',
  });
  await rows("update business_profiles set currency = 'USD' where tenant_id = $1", [
    owner.tenantId,
  ]);
  const number = newPhone();
  await send('POST', owner, '/phone-numbers', { number, label: 'Main', forwardTo: newPhone() });
  return { ...owner, number };
}
async function lead(b: Actor, overrides: Record<string, unknown> = {}) {
  const response = await send('POST', b, '/leads', {
    name: 'Casey Customer',
    phone: newPhone(),
    source: 'phone',
    consent: true,
    ...overrides,
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ lead: { id: string; contactId: string } }>().lead;
}

describe('visits the customer was told about', () => {
  // Monday 15 March at 9:00, Tuesday at 9:00, and Saturday, which is outside the opening hours.
  const MONDAY = '2027-03-15T13:00:00.000Z';
  const TUESDAY = '2027-03-16T13:00:00.000Z';
  const SATURDAY = '2027-03-20T13:00:00.000Z';

  async function booked() {
    const b = await business();
    await send('PUT', b, '/hours', {
      intervals: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '17:00' })),
    });

    const technician = await addMember(t, b, 'technician');
    const customer = await lead(b);
    const made = await send('POST', b, '/appointments', {
      leadId: customer.id,
      startsAt: MONDAY,
      technicianMembershipId: technician.membershipId,
      remindersConsent: true,
      idempotencyKey: newKey(),
    });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json<{ id: string }>().id;
    const move = (startsAt: string) => send('PUT', b, `/appointments/${id}/time`, { startsAt });
    const texts = async () => (await messagesOf(b.tenantId)).map((message) => message.body);
    return { b, id, move, texts, technician };
  }

  it('says so when a visit is put on hold, and again when it is cancelled', async () => {
    const { b, id, move, texts } = await booked();
    const moved = await move(SATURDAY);
    expect(moved.json<{ status: string }>().status, moved.body).toBe('pending_approval');
    expect((await texts()).at(-1)).toMatch(/Monday, March 15.*has to change/);
    const cancelled = await send('POST', b, `/appointments/${id}/cancel`, { reason: 'No staff' });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    // The time the customer knows, not the one that was never confirmed.
    expect((await texts()).at(-1)).toMatch(/Monday, March 15.*has been cancelled/);
    expect(await texts()).toHaveLength(3);
  });

  it('tells every move, also one back to a time it had before', async () => {
    const { move, texts } = await booked();
    for (const time of [TUESDAY, MONDAY, TUESDAY]) {
      expect((await move(time)).statusCode).toBe(200);
    }
    const sent = await texts();
    expect(sent).toHaveLength(4);
    expect(sent.at(-1)).toContain('Tuesday, March 16');
    // Moving it to where it already is tells the customer nothing new.
    await move(TUESDAY);
    expect(await texts()).toHaveLength(4);
  });
});

describe('merging two customers', () => {
  it('brings visits, quotes and conversations along', async () => {
    const b = await business();
    const email = `casey-${newKey()}@example.test`;
    const first = await lead(b, { name: 'First', email });
    const second = await lead(b, { name: 'Second', email });
    expect(second.contactId).not.toBe(first.contactId);
    const quote = await send('POST', b, '/quotes', {
      leadId: second.id,
      idempotencyKey: newKey(),
      lines: [{ description: 'Work', quantity: 1, unitAmountCents: 5000 }],
    });
    await send('POST', b, `/quotes/${quote.json<QuoteDetail>().quote.id}/send`, {});
    await rows(
      `insert into appointments (id, tenant_id, contact_id, lead_id, status, starts_at, ends_at, time_zone)
       values ($1, $2, $3, $4, 'pending_approval', now() + interval '1 day', now() + interval '25 hours', 'UTC')`,
      [newId(), b.tenantId, second.contactId, second.id],
    );
    const [pair] = (await send('GET', b, '/duplicates')).json<{ items: Duplicate[] }>().items;
    const merged = await send('POST', b, `/duplicates/${pair?.id}/merge`, {
      keepContactId: first.contactId,
    });
    expect(merged.statusCode, merged.body).toBe(200);
    for (const table of ['appointments', 'quotes', 'conversations']) {
      const owners = await rows<{ contact_id: string }>(
        `select contact_id from ${table} where tenant_id = $1`,
        [b.tenantId],
      );
      expect(
        owners.map((row) => row.contact_id),
        table,
      ).toEqual([first.contactId]);
    }
  });
});

describe('asking for payment', () => {
  const SECRET = `whsec_${'B2'.repeat(12)}`;
  async function accepted() {
    const b = await business();
    const saved = await send('PUT', b, '/payment-connection', {
      secretKey: `rk_test_${'A1'.repeat(12)}`,
      webhookSecret: SECRET,
    });
    expect(saved.statusCode).toBe(200);
    const customer = await lead(b);
    const made = await send('POST', b, '/quotes', {
      leadId: customer.id,
      idempotencyKey: newKey(),
      lines: [{ description: 'Work', quantity: 1, unitAmountCents: 30_000 }],
    });
    const quoteId = made.json<QuoteDetail>().quote.id;
    await rows(
      "update quotes set status = 'accepted', decided_at = now(), sent_at = now(), valid_until = now() + interval '30 days' where id = $1",
      [quoteId],
    );
    const ask = () => send('POST', b, '/payments', { quoteId, notify: false });
    return { b, quoteId, ask };
  }
  const pages = () => t.stripe.calls.filter((c) => c.url.endsWith('/checkout/sessions'));
  const closed = () => t.stripe.calls.filter((c) => c.url.endsWith('/expire')).map((c) => c.url);
  const sessionOf = async (id: string) =>
    (
      await rows<{ s: string }>('select provider_session_id as s from payments where id = $1', [id])
    )[0]?.s ?? '';
  const pay = (b: Actor, session: string) => {
    const body = JSON.stringify({
      id: `evt_${newId().replace(/-/g, '')}`,
      type: 'checkout.session.completed',
      data: {
        object: {
          object: 'checkout.session',
          id: session,
          payment_status: 'paid',
          amount_total: 30_000,
          currency: 'usd',
          metadata: {},
        },
      },
    });
    return t.app.inject({
      method: 'POST',
      url: `/webhooks/stripe/${b.tenantId}`,
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signStripeEvent(SECRET, body, fixedNow),
      },
      payload: body,
    });
  };

  it('texts the link of an open request once the customer has agreed', async () => {
    const { b, quoteId } = await accepted();
    await rows('delete from consent_records where tenant_id = $1', [b.tenantId]);
    const ask = async () =>
      (await send('POST', b, '/payments', { quoteId })).json<{ delivery: string }>().delivery;
    expect(await ask()).toBe('blocked');
    const [open] = (await send('GET', b, '/leads')).json<{ items: Array<{ id: string }> }>().items;
    await send('POST', b, `/leads/${open?.id}/consent`, { granted: true, method: 'in_person' });
    expect(await ask()).toBe('queued');
    // Asking a third time does not text it twice.
    await ask();
    expect((await messagesOf(b.tenantId)).filter((m) => m.status === 'queued')).toHaveLength(1);
    expect(pages()).toHaveLength(1);
  });

  it('makes one page when a second request arrives while Stripe is answering', async () => {
    const { ask } = await accepted();
    let second: Awaited<ReturnType<typeof ask>> | undefined;
    t.stripe.during = async () => {
      second = await ask();
    };
    const first = await ask();
    expect(first.statusCode, first.body).toBe(200);
    expect(second?.statusCode).toBe(409);
    expect(pages()).toHaveLength(1);
    // And two at the same moment.
    const other = await accepted();
    await Promise.all([other.ask(), other.ask()]);
    expect(pages()).toHaveLength(2);
  });

  it('closes a page whose request was withdrawn meanwhile', async () => {
    const { quoteId, ask } = await accepted();
    t.stripe.during = () =>
      rows("update payments set status = 'expired' where quote_id = $1", [quoteId]);
    expect((await ask()).statusCode).toBe(409);
    expect(closed()).toHaveLength(1);
    expect((await ask()).json<{ payment: Payment }>().payment.url).toContain('https://');
  });

  it('closes the other page once one is paid, and flags a second payment', async () => {
    const { b, ask } = await accepted();
    const one = (await ask()).json<{ payment: Payment }>().payment;
    const oneSession = await sessionOf(one.id);
    await rows("update payments set status = 'expired' where id = $1", [one.id]);
    const two = (await ask()).json<{ payment: Payment }>().payment;
    const twoSession = await sessionOf(two.id);
    expect((await pay(b, oneSession)).statusCode).toBe(200);
    expect(closed()).toEqual([`https://api.stripe.com/v1/checkout/sessions/${twoSession}/expire`]);
    // Paid all the same, a moment before Stripe closed it.
    expect((await pay(b, twoSession)).statusCode).toBe(200);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('payment.paid_twice');
  });
});

describe('removing a team member', () => {
  it('frees their leads, and explains when their visits keep them in the records', async () => {
    const b = await business();
    const dispatcher = await addMember(t, b, 'dispatcher');
    const customer = await lead(b);
    const assigned = await send('PUT', b, `/leads/${customer.id}/assignee`, {
      membershipId: dispatcher.membershipId,
    });
    expect(assigned.statusCode).toBe(200);
    expect((await send('DELETE', b, `/members/${dispatcher.membershipId}`)).statusCode).toBe(200);
    const detail = await send('GET', b, `/leads/${customer.id}`);
    expect(detail.json<{ lead: { assignedMembershipId: string | null } }>().lead).toMatchObject({
      assignedMembershipId: null,
    });

    const technician = await addMember(t, b, 'technician');
    await rows(
      `insert into appointments (id, tenant_id, contact_id, lead_id, technician_membership_id, status, starts_at, ends_at, time_zone)
       values ($1, $2, $3, $4, $5, 'completed', now() - interval '2 days', now() - interval '47 hours', 'UTC')`,
      [newId(), b.tenantId, customer.contactId, customer.id, technician.membershipId],
    );
    const refused = await send('DELETE', b, `/members/${technician.membershipId}`);
    expect(refused.statusCode).toBe(422);
    expect(refused.body).toContain('Turn off their access instead');
  });
});

describe('business phone numbers', () => {
  const incoming = async (to: string) => {
    const path = '/webhooks/twilio/voice';
    const params = { CallSid: `CA${newKey()}`, To: to, From: newPhone() };
    const response = await t.app.inject({
      method: 'POST',
      url: path,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-twilio-signature': twilioSignature(
          TEST_TWILIO_TOKEN,
          `https://api.quotering.test${path}`,
          params,
        ),
      },
      payload: new URLSearchParams(params).toString(),
    });
    return response.body;
  };

  it('work only once the platform has approved them', async () => {
    t.numbersWait = true;
    const b = await signUp(t);
    await setBusinessForTest(b.tenantId, { mode: 'live', country: 'US' });
    const number = newPhone();
    const added = await send('POST', b, '/phone-numbers', {
      number,
      label: 'Main',
      forwardTo: newPhone(),
    });
    expect(added.json<PhoneNumber>().approved).toBe(false);
    expect(await incoming(number)).not.toContain('<Dial');
    const customer = await lead(b);
    await send('POST', b, '/evidence-requests', { leadId: customer.id, note: null });
    expect((await messagesOf(b.tenantId)).at(-1)?.blocked_reason).toBe('number_not_approved');

    const path = '/api/v1/platform/phone-numbers';
    const { id } = added.json<PhoneNumber>();
    expect((await call(t, 'POST', `${path}/${id}/approve`, { cookie: b.cookie })).statusCode).toBe(
      403,
    );
    const admin = await signUp(t);
    await makePlatformAdmin(admin.userId);
    const waiting = await call(t, 'GET', path, { cookie: admin.cookie });
    expect(waiting.json<{ items: Array<{ id: string }> }>().items.map((n) => n.id)).toContain(id);
    const approve = () => call(t, 'POST', `${path}/${id}/approve`, { cookie: admin.cookie });
    expect((await approve()).statusCode).toBe(200);
    expect((await approve()).statusCode).toBe(404);
    expect(await incoming(number)).toContain('<Dial');
    expect(await auditActions({ tenantId: b.tenantId })).toContain('platform.number_approved');
  });

  it('can be taken away from a business that does not own them', async () => {
    t.numbersWait = true;
    const squatter = await signUp(t);
    const number = newPhone();
    const { id } = (
      await send('POST', squatter, '/phone-numbers', { number, label: 'Not mine' })
    ).json<PhoneNumber>();
    const admin = await signUp(t);
    await makePlatformAdmin(admin.userId);
    const rejected = await call(t, 'POST', `/api/v1/platform/phone-numbers/${id}/reject`, {
      cookie: admin.cookie,
    });
    expect(rejected.statusCode).toBe(200);
    const owner = await signUp(t);
    expect(
      (await send('POST', owner, '/phone-numbers', { number, label: 'Mine' })).statusCode,
    ).toBe(201);
  });

  it('do not forward calls abroad or to premium numbers', async () => {
    const b = await signUp(t);
    for (const forwardTo of ['+37255501000', '+19005550100', '+18765550100']) {
      const refused = await send('POST', b, '/phone-numbers', {
        number: newPhone(),
        label: 'Main',
        forwardTo,
      });
      expect(refused.statusCode, forwardTo).toBe(422);
    }
  });
});

describe('large uploads', () => {
  // Not a file type any route reads: a 415 would mean the body was looked at first.
  const headers = { 'content-type': 'application/x-unknown' };
  const body = Buffer.alloc(1024);

  it('are refused before they are read, without a session or a working link', async () => {
    const b = await business();
    const customer = await lead(b);
    const path = `/api/v1/t/${b.tenantId}/leads/${customer.id}/evidence`;
    expect((await call(t, 'POST', path, { body, headers })).statusCode).toBe(401);
    expect((await call(t, 'POST', path, { body, headers, cookie: b.cookie })).statusCode).toBe(415);
    const made = await call(t, 'POST', '/api/v1/public/b/no-such-business/upload', {
      body,
      headers: { ...headers, 'x-link-token': 'x'.repeat(43) },
    });
    expect(made.statusCode).toBe(404);
  });
});

describe('working from the lead page', () => {
  it('lists the customer’s quotes, visits and conversations', async () => {
    const b = await business();
    const customer = await lead(b);
    const made = await send('POST', b, '/quotes', {
      leadId: customer.id,
      lines: [{ description: 'Work', quantity: 1, unitAmountCents: 9000 }],
      idempotencyKey: newKey(),
    });
    const { quote } = made.json<QuoteDetail>();
    await send('POST', b, `/quotes/${quote.id}/send`, {});
    const related = (await send('GET', b, `/leads/${customer.id}/related`)).json<LeadRelated>();
    expect(related.quotes).toEqual([
      { id: quote.id, number: 1, status: 'sent', totalCents: 9000, currency: 'USD' },
    ]);
    expect(related.visits).toEqual([]);
    expect(related.conversations).toMatchObject([{ channel: 'sms', status: 'open' }]);

    const other = await business();
    expect((await send('GET', other, `/leads/${customer.id}/related`)).statusCode).toBe(404);
    const technician = await addMember(t, b, 'technician');
    expect(
      (
        await call(t, 'GET', `/api/v1/t/${b.tenantId}/leads/${customer.id}/related`, {
          cookie: technician.cookie,
        })
      ).statusCode,
    ).toBe(403);
  });

  it('texts a customer who agreed, and refuses one who did not or who said no', async () => {
    const b = await business();
    const write = (leadId: string) =>
      send('POST', b, `/leads/${leadId}/messages`, { body: 'We can come on Tuesday.' });

    const agreed = await lead(b);
    const sent = await write(agreed.id);
    expect(sent.statusCode).toBe(200);
    expect(sent.json<ConversationDetail>()).toMatchObject({
      conversation: { leadId: agreed.id, aiMode: 'human' },
      messages: [{ body: 'We can come on Tuesday.', author: 'staff', status: 'queued' }],
    });
    // A second text joins the same conversation, also after it was closed.
    const { id } = sent.json<ConversationDetail>().conversation;
    await send('PUT', b, `/conversations/${id}/status`, { status: 'closed' });
    const again = (await write(agreed.id)).json<ConversationDetail>();
    expect(again.conversation).toMatchObject({ id, status: 'open' });
    expect(again.messages).toHaveLength(2);

    const silent = await lead(b, { consent: false });
    expect((await write(silent.id)).statusCode).toBe(422);
    await send('POST', b, `/leads/${silent.id}/consent`, { granted: true, method: 'phone' });
    expect((await write(silent.id)).statusCode).toBe(200);
    fixedNow = new Date(START.getTime() + 60_000);
    await send('POST', b, `/leads/${silent.id}/consent`, { granted: false, method: 'phone' });
    expect((await write(silent.id)).statusCode).toBe(422);
    expect(await messagesOf(b.tenantId)).toHaveLength(3);
  });
});
