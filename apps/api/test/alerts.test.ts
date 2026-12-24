import { dispatchOutboundEvents, twilioSignature } from '@quotering/core';
import { withAdmin } from '@quotering/db/testing';
import type { LeadDetail, QuoteDetail, SendQuoteResponse } from '@quotering/shared';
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
import {
  auditActions,
  countRows,
  messagesOf,
  setBusinessForTest,
  setTenantStatusForTest,
} from './support';

/** What the business is told, and what customers are sent when something is urgent or off. */

let t: TestApp;
const START = new Date('2027-03-08T15:00:00Z');
let fixedNow = START;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

beforeAll(async () => {
  t = await createTestApp({ now: () => fixedNow });
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  fixedNow = START;
  t.sender.clear();
  t.ai.clear();
  t.pendingJobs.length = 0;
  t.staffJobs.length = 0;
  t.mailer.sent.length = 0;
});

// Business numbers are unique across the whole database, and the test database keeps its rows
// between runs. Earlier runs started at a random place below 700,000, so this starts above it,
// from the clock: two runs would have to start 290,000 seconds apart to overlap.
let counter = 700000 + (Math.floor(Date.now() / 1000) % 290000);
const newPhone = () => `+1415${String(3000000 + (counter += 1)).padStart(7, '0')}`;
const send = (method: 'GET' | 'POST' | 'PUT', b: Actor, path: string, body?: unknown) =>
  call(t, method, `/api/v1/t/${b.tenantId}${path}`, { cookie: b.cookie, body });

interface Business extends Actor {
  number: string;
  contacts: string[];
}

async function business(
  options: { assistant?: boolean; contacts?: number; emergencies?: boolean } = {},
): Promise<Business> {
  const owner = await signUp(t, {
    businessName: `Alert Plumbing ${Math.random().toString(36).slice(2, 8)}`,
  });
  await setBusinessForTest(owner.tenantId, { mode: 'live', country: 'US' });
  const number = newPhone();
  const added = await send('POST', owner, '/phone-numbers', {
    number,
    label: 'Main',
    forwardTo: newPhone(),
  });
  expect(added.statusCode).toBe(201);
  if (options.assistant) {
    const saved = await send('PUT', owner, '/ai-settings', {
      enabled: true,
      assistantName: 'Robin',
    });
    expect(saved.statusCode).toBe(200);
  }
  const contacts = Array.from({ length: options.contacts ?? 0 }, newPhone);
  if (contacts.length > 0) {
    const saved = await send('PUT', owner, '/emergency-settings', {
      enabled: options.emergencies ?? true,
      contacts: contacts.map((phone, index) => ({ name: `Contact ${index + 1}`, phone })),
      escalateAfterMinutes: 10,
    });
    expect(saved.statusCode).toBe(200);
  }
  return { ...owner, number, contacts };
}

async function provider(path: string, params: Record<string, string>) {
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
  expect(response.statusCode).toBe(200);
  return response.body;
}
const sid = (prefix: string) =>
  `${prefix}${Math.random().toString(16).slice(2)}${(counter += 1).toString(16)}`;
const text = (b: Business, from: string, body: string) =>
  provider('/webhooks/twilio/sms', { MessageSid: sid('SM'), To: b.number, From: from, Body: body });

const conversation = (b: Actor) =>
  withAdmin(async (admin) => {
    const result = await admin.query(
      'select id, ai_mode, needs_review, review_reason from conversations where tenant_id = $1',
      [b.tenantId],
    );
    return result.rows[0] as {
      id: string;
      ai_mode: string;
      needs_review: boolean;
      review_reason: string | null;
    };
  });

const DANGER = 'I can smell gas in my kitchen';
const leadsOf = async (b: Actor) =>
  (await send('GET', b, '/leads')).json<{ items: Array<{ id: string }> }>().items;

describe('reported danger', () => {
  it('gets the safety advice even when the customer writes again at once', async () => {
    const b = await business({ assistant: true });
    const from = newPhone();
    await text(b, from, DANGER);
    await text(b, from, 'please come quickly');
    await t.runJobs();
    const bodies = t.sender.to(from).map((message) => message.body);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('call your local emergency number');
    expect(await conversation(b)).toMatchObject({ ai_mode: 'human', needs_review: true });
  });

  it('is acted on with the assistant switched off, and in the website chat', async () => {
    const b = await business();
    const from = newPhone();
    await text(b, from, DANGER);
    expect(await t.runJobs()).toEqual(['safety_stop', 'sent']);
    expect(t.sender.to(from)).toHaveLength(1);
    expect(await conversation(b)).toMatchObject({ needs_review: true, review_reason: 'safety' });

    const other = await business();
    const slug = await withAdmin(async (admin) => {
      const found = await admin.query('select slug from tenants where id = $1', [other.tenantId]);
      return (found.rows[0] as { slug: string }).slug;
    });
    const started = await call(t, 'POST', `/api/v1/public/b/${slug}/chat`, {
      body: {
        name: 'Casey',
        phone: newPhone(),
        message: DANGER,
        consent: true,
        idempotencyKey: `chat_${Math.random().toString(36).slice(2)}abcdefgh`,
        elapsedMs: 9000,
      },
    });
    expect(started.statusCode, started.body).toBe(201);
    await t.runJobs();
    expect(await conversation(other)).toMatchObject({ needs_review: true });
    expect((await messagesOf(other.tenantId)).at(-1)?.body).toContain('local emergency number');
  });

  it('is told once an hour, not with every message', async () => {
    const b = await business();
    const from = newPhone();
    await text(b, from, DANGER);
    await t.runJobs();
    fixedNow = new Date(START.getTime() + MINUTE);
    await text(b, from, 'The gas leak is getting worse, I smell gas');
    await t.runJobs();
    expect(t.sender.to(from)).toHaveLength(1);
    fixedNow = new Date(START.getTime() + 2 * 60 * MINUTE);
    await text(b, from, DANGER);
    await t.runJobs();
    expect(t.sender.to(from)).toHaveLength(2);
  });

  it('emails the owner, and texts the emergency contacts in turn until one replies', async () => {
    const b = await business({ contacts: 2 });
    const [first = '', second = ''] = b.contacts;
    await text(b, newPhone(), DANGER);
    await t.runJobs();
    await t.runStaffJobs();
    expect(t.mailer.last(b.email)?.subject).toContain('Possible emergency');
    const { id } = await conversation(b);
    expect(t.mailer.last(b.email)?.text).toContain(`/t/${b.tenantId}/inbox/${id}`);
    expect(t.sender.to(first)).toHaveLength(1);
    expect(t.sender.to(first)[0]?.body).toContain('Reply OK');
    // The customer's words are not copied into the text.
    expect(t.sender.to(first)[0]?.body).not.toContain('gas');
    expect(t.sender.to(second)).toHaveLength(0);

    fixedNow = new Date(START.getTime() + 11 * MINUTE);
    expect(await t.runStaffJobs()).toEqual(['sent']);
    expect(t.sender.to(second)).toHaveLength(1);

    const before = await countRows('leads', b.tenantId);
    await text(b, second, 'OK on my way');
    await t.runJobs();
    // The answer is not a customer's message.
    expect(await countRows('leads', b.tenantId)).toBe(before);
    fixedNow = new Date(START.getTime() + 60 * MINUTE);
    expect(await t.runStaffJobs()).toEqual(['acknowledged']);
    expect(t.sender.to(first)).toHaveLength(1);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('emergency.acknowledged');
  });

  it('stops calling out when someone handles it in the inbox, and gives up after two rounds', async () => {
    const handled = await business({ contacts: 2 });
    await text(handled, newPhone(), DANGER);
    await t.runJobs();
    await t.runStaffJobs();
    const { id } = await conversation(handled);
    const reply = await send('POST', handled, `/conversations/${id}/messages`, {
      body: 'We are on our way.',
      idempotencyKey: `reply_${Math.random().toString(36).slice(2)}abcdefgh`,
    });
    expect(reply.statusCode, reply.body).toBeLessThan(300);
    fixedNow = new Date(START.getTime() + 11 * MINUTE);
    expect(await t.runStaffJobs()).toEqual(['acknowledged']);
    expect(t.sender.to(handled.contacts[1] ?? '')).toHaveLength(0);

    fixedNow = START;
    const ignored = await business({ contacts: 1 });
    await text(ignored, newPhone(), DANGER);
    await t.runJobs();
    const outcomes: string[] = [];
    for (let step = 0; step < 6; step += 1) {
      outcomes.push(...(await t.runStaffJobs()));
      fixedNow = new Date(fixedNow.getTime() + 11 * MINUTE);
    }
    expect(t.sender.to(ignored.contacts[0] ?? '')).toHaveLength(2);
    expect(outcomes.at(-1)).toBe('exhausted');
  });

  it('keeps to the test numbers until the business is live', async () => {
    const b = await business({ contacts: 1 });
    await setBusinessForTest(b.tenantId, { mode: 'test' });
    await text(b, newPhone(), DANGER);
    await t.runJobs();
    await t.runStaffJobs();
    expect(t.sender.sent).toHaveLength(0);
    // The email still goes: it reaches only the team.
    expect(t.mailer.last(b.email)?.subject).toContain('Possible emergency');
  });

  it('gets its advice even when the plan has no messages left', async () => {
    const b = await business();
    await withAdmin((admin) =>
      admin.query(
        `insert into messages (id, tenant_id, conversation_id, direction, author, body, purpose, status, created_at)
         select gen_random_uuid(), $1, c.id, 'outbound', 'system', 'x', 'transactional', 'sent', $2::timestamptz
           from conversations c, generate_series(1, 5000) where c.tenant_id = $1`,
        [b.tenantId, START],
      ),
    );
    const from = newPhone();
    await text(b, from, 'Hello');
    await withAdmin((admin) =>
      admin.query(
        `insert into messages (id, tenant_id, conversation_id, direction, author, body, purpose, status, created_at)
         select gen_random_uuid(), $1, c.id, 'outbound', 'system', 'x', 'transactional', 'sent', $2::timestamptz
           from conversations c, generate_series(1, 5000) where c.tenant_id = $1`,
        [b.tenantId, START],
      ),
    );
    await text(b, from, DANGER);
    await t.runJobs();
    expect(t.sender.to(from)).toHaveLength(1);
  });
});

describe('telling the team', () => {
  it('emails about a missed call and a new request, but not a lead a colleague typed in', async () => {
    const b = await business();
    const manager = await addMember(t, b, 'admin');
    const technician = await addMember(t, b, 'technician');
    await withAdmin((admin) =>
      admin.query('update users set email_verified_at = now() where id = any($1)', [
        [b.userId, manager.userId, technician.userId],
      ]),
    );
    t.mailer.sent.length = 0;
    const params = { CallSid: sid('CA'), To: b.number, From: newPhone() };
    await provider('/webhooks/twilio/voice', params);
    await provider('/webhooks/twilio/voice/dial', { ...params, DialCallStatus: 'no-answer' });
    await t.runJobs();
    await dispatchOutboundEvents(t.app.integrations, [b.tenantId]);
    await t.runStaffJobs();
    // One notice each, not a second one for the lead the call became.
    expect(t.mailer.sent.map((mail) => mail.to).sort()).toEqual([b.email, manager.email].sort());
    expect(t.mailer.sent[0]?.subject).toContain('Missed call');

    t.mailer.sent.length = 0;
    await text(b, newPhone(), 'My tap leaks');
    await dispatchOutboundEvents(t.app.integrations, [b.tenantId]);
    await t.runStaffJobs();
    expect(t.mailer.last(b.email)?.subject).toContain('New lead');

    t.mailer.sent.length = 0;
    await send('POST', b, '/leads', { name: 'Typed In', phone: newPhone(), source: 'phone' });
    await dispatchOutboundEvents(t.app.integrations, [b.tenantId]);
    await t.runStaffJobs();
    expect(t.mailer.sent).toHaveLength(0);
  });

  it('follows the switches in the notification settings', async () => {
    const b = await business();
    await withAdmin((admin) =>
      admin.query('update users set email_verified_at = now() where id = $1', [b.userId]),
    );
    const saved = await send('PUT', b, '/notification-settings', {
      recipients: 'owners',
      events: { new_lead: { email: false, sms: false } },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    await text(b, newPhone(), 'My tap leaks');
    await dispatchOutboundEvents(t.app.integrations, [b.tenantId]);
    expect(await t.runStaffJobs()).toEqual([]);
  });
});

describe('a suspended business', () => {
  it('sends nothing, answers nothing and rings no phone, but an opt-out is still confirmed', async () => {
    const b = await business({ assistant: true, contacts: 1 });
    const from = newPhone();
    await text(b, from, 'Hi, my tap leaks');
    await setTenantStatusForTest(b.tenantId, 'suspended');
    await t.runJobs();
    await text(b, from, DANGER);
    await t.runJobs();
    await t.runStaffJobs();
    expect(t.sender.sent).toHaveLength(0);
    const answer = await provider('/webhooks/twilio/voice', {
      CallSid: sid('CA'),
      To: b.number,
      From: from,
    });
    expect(answer).not.toContain('<Dial');
    await t.runJobs();
    expect(t.sender.sent).toHaveLength(0);

    await text(b, from, 'STOP');
    await t.runJobs();
    expect(t.sender.to(from)).toHaveLength(1);
  });

  it('does not send a message that was already waiting', async () => {
    const b = await business();
    await send('PUT', b, '/recovery-settings', { enabled: true });
    const params = { CallSid: sid('CA'), To: b.number, From: newPhone() };
    await provider('/webhooks/twilio/voice', params);
    await provider('/webhooks/twilio/voice/dial', { ...params, DialCallStatus: 'busy' });
    expect(await t.runJobs(1)).toEqual(['recovered']);
    await setTenantStatusForTest(b.tenantId, 'suspended');
    expect(await t.runJobs()).toEqual(['blocked']);
    expect((await messagesOf(b.tenantId))[0]?.blocked_reason).toBe('tenant_suspended');
  });
});

describe('agreement to be contacted', () => {
  it('lets staff record it for a customer who texted first, so the quote goes out', async () => {
    const b = await business();
    const from = newPhone();
    await text(b, from, 'Hi, my tap leaks, can I get a quote?');
    const [lead] = await leadsOf(b);
    const created = await send('POST', b, '/quotes', {
      leadId: lead?.id,
      idempotencyKey: `key_${Math.random().toString(36).slice(2)}abcdef`,
      lines: [{ description: 'Repair', quantity: 1, unitAmountCents: 10_000 }],
    });
    const { quote } = created.json<QuoteDetail>();
    const first = await send('POST', b, `/quotes/${quote.id}/send`, {});
    expect(first.json<SendQuoteResponse>()).toMatchObject({
      delivery: 'blocked',
      blockedReason: 'no_consent',
    });

    const recorded = await send('POST', b, `/leads/${lead?.id}/consent`, {
      granted: true,
      method: 'phone',
    });
    expect(recorded.statusCode).toBe(200);
    const detail = recorded.json<LeadDetail>();
    expect(detail.contact.consents).toContainEqual(
      expect.objectContaining({ purpose: 'contact', granted: true, source: 'staff' }),
    );
    expect(detail.timeline[0]?.type).toBe('consent_recorded');
    expect(detail.contact.consents.some((c) => c.purpose === 'marketing')).toBe(false);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('consent.recorded');

    fixedNow = new Date(START.getTime() + MINUTE);
    const again = await send('POST', b, `/quotes/${quote.id}/send`, {});
    expect(again.json<SendQuoteResponse>().delivery, again.body).toBe('queued');

    // The latest answer counts.
    fixedNow = new Date(START.getTime() + 2 * MINUTE);
    await send('POST', b, `/leads/${lead?.id}/consent`, { granted: false, method: 'in_writing' });
    const last = await send('POST', b, `/quotes/${quote.id}/send`, {});
    expect(last.json<SendQuoteResponse>().blockedReason, last.body).toBe('no_consent');
  });

  it('is not for technicians, other businesses or made-up methods', async () => {
    const b = await business();
    await text(b, newPhone(), 'Hello');
    const [lead] = await leadsOf(b);
    const path = `/api/v1/t/${b.tenantId}/leads/${lead?.id}/consent`;
    const body = { granted: true, method: 'phone' };
    const technician = await addMember(t, b, 'technician');
    expect((await call(t, 'POST', path, { cookie: technician.cookie, body })).statusCode).toBe(403);
    const other = await business();
    expect((await send('POST', other, `/leads/${lead?.id}/consent`, body)).statusCode).toBe(404);
    expect(
      (await call(t, 'POST', path, { cookie: b.cookie, body: { ...body, method: 'guess' } }))
        .statusCode,
    ).toBe(400);
  });
});

describe('a customer who already booked', () => {
  const setLead = (b: Actor, status: string, updatedAt: Date) =>
    withAdmin((admin) =>
      admin.query('update leads set status = $2, updated_at = $3 where tenant_id = $1', [
        b.tenantId,
        status,
        updatedAt,
      ]),
    );

  it('stays with that work when they write or call, until it is long past', async () => {
    const b = await business();
    const from = newPhone();
    await text(b, from, 'My tap leaks');
    await setLead(b, 'booked', START);
    await text(b, from, 'Thanks, see you then');
    expect(await leadsOf(b)).toHaveLength(1);
    const params = { CallSid: sid('CA'), To: b.number, From: from };
    await provider('/webhooks/twilio/voice', params);
    await provider('/webhooks/twilio/voice/dial', { ...params, DialCallStatus: 'no-answer' });
    await t.runJobs();
    expect(await leadsOf(b)).toHaveLength(1);

    fixedNow = new Date(START.getTime() + 31 * DAY);
    await text(b, from, 'Now the boiler is broken');
    // Counted in the database: the session has ended by then.
    expect(await countRows('leads', b.tenantId)).toBe(2);
  });

  it('starts a new request after a lost one', async () => {
    const b = await business();
    const from = newPhone();
    await text(b, from, 'My tap leaks');
    await setLead(b, 'lost', START);
    await text(b, from, 'Hello again');
    expect(await leadsOf(b)).toHaveLength(2);
  });
});
