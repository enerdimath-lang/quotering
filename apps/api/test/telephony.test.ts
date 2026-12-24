import { ChannelError, sendMessageJob, twilioSignature } from '@quotering/core';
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
import { auditActions, countRows, messagesOf, setBusinessForTest } from './support';

let t: TestApp;
/** When set, the app's clock. Otherwise the real time. */
let fixedNow: Date | null = null;

beforeAll(async () => {
  t = await createTestApp({ now: () => fixedNow ?? new Date() });
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  fixedNow = null;
  t.sender.clear();
  t.pendingJobs.length = 0;
});

const BASE = 'https://api.quotering.test';
const PATHS = {
  voice: '/webhooks/twilio/voice',
  dial: '/webhooks/twilio/voice/dial',
  callStatus: '/webhooks/twilio/voice/status',
  sms: '/webhooks/twilio/sms',
  smsStatus: '/webhooks/twilio/sms/status',
};

const SCREEN = '/webhooks/twilio/voice/screen';

// Business numbers are unique across the whole database, and the test database keeps its rows
// between runs. Earlier runs started at a random place below 700,000, so this starts above it,
// from the clock: two runs would have to start 290,000 seconds apart to overlap.
let counter = 700000 + (Math.floor(Date.now() / 1000) % 290000);
/** A different valid US number each time. */
const newPhone = () => `+1628${String(2000000 + (counter += 1)).padStart(7, '0')}`;
const newSid = (prefix: string) =>
  `${prefix}${Date.now().toString(16)}${(counter += 1).toString(16)}${Math.random().toString(16).slice(2, 12)}`;

/** Posts a provider event the way Twilio does: a signed form. */
function provider(
  path: string,
  params: Record<string, string>,
  options: { signature?: string | null; token?: string } = {},
) {
  const signature =
    options.signature === undefined
      ? twilioSignature(options.token ?? TEST_TWILIO_TOKEN, `${BASE}${path}`, params)
      : options.signature;
  return t.app.inject({
    method: 'POST',
    url: path,
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(signature === null ? {} : { 'x-twilio-signature': signature }),
    },
    payload: new URLSearchParams(params).toString(),
  });
}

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
  number: string;
  numberId: string;
  forwardTo: string;
  name: string;
}

/** A live US business with one number and missed-call replies switched on. */
async function business(
  options: {
    enabled?: boolean;
    mode?: 'test' | 'live';
    country?: string | null;
    timeZone?: string | null;
    settings?: Record<string, unknown>;
    number?: Record<string, unknown>;
  } = {},
): Promise<Business> {
  const name = `Bright Plumbing ${Math.random().toString(36).slice(2, 8)}`;
  const owner = await signUp(t, { businessName: name });
  await setBusinessForTest(owner.tenantId, {
    mode: options.mode ?? 'live',
    country: options.country === undefined ? 'US' : options.country,
    timeZone: options.timeZone ?? null,
  });
  const number = newPhone();
  const forwardTo = newPhone();
  const added = await send('POST', owner, '/phone-numbers', {
    number,
    label: 'Main line',
    forwardTo,
    ...options.number,
  });
  expect(added.statusCode).toBe(201);
  const saved = await send('PUT', owner, '/recovery-settings', {
    enabled: options.enabled ?? true,
    ...options.settings,
  });
  expect(saved.statusCode).toBe(200);
  return { ...owner, number, forwardTo, name, numberId: added.json<{ id: string }>().id };
}

/** A call that rings and is not answered. Returns the provider's call id and the caller. */
async function missedCall(
  b: Business,
  options: { from?: string | null; callSid?: string; outcome?: string } = {},
) {
  const callSid = options.callSid ?? newSid('CA');
  const from = options.from === undefined ? newPhone() : options.from;
  const params = { CallSid: callSid, To: b.number, ...(from ? { From: from } : {}) };
  const voice = await provider(PATHS.voice, { ...params, CallStatus: 'ringing' });
  expect(voice.statusCode).toBe(200);
  const dial = await provider(PATHS.dial, {
    ...params,
    DialCallStatus: options.outcome ?? 'no-answer',
  });
  expect(dial.statusCode).toBe(200);
  return { callSid, from, params, voice, dial };
}

const calls = async (b: Actor) =>
  (await get(b, '/calls')).json<{
    items: Array<{
      id: string;
      status: string;
      fromNumber: string | null;
      leadId: string | null;
      contactId: string | null;
      afterHours: boolean | null;
      isTest: boolean;
      reply: { status: string; blockedReason: string | null } | null;
    }>;
  }>().items;

/** The next moment at which it is `hour` o'clock in New York. */
function nextNewYorkHour(hour: number): Date {
  const start = new Date();
  start.setUTCMinutes(30, 0, 0);
  for (let step = 1; step <= 30; step += 1) {
    const candidate = new Date(start.getTime() + step * 60 * 60 * 1000);
    const local = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/New_York',
        hour: 'numeric',
        hourCycle: 'h23',
      }).format(candidate),
    );
    if (local === hour) return candidate;
  }
  throw new Error('No such hour');
}

describe('provider signatures', () => {
  it('refuses an event with a wrong, missing or foreign signature and stores nothing', async () => {
    const b = await business();
    const from = newPhone();
    const attempts: Array<[string, Record<string, string>]> = [
      [PATHS.voice, { CallSid: newSid('CA'), To: b.number, From: from }],
      [
        PATHS.dial,
        { CallSid: newSid('CA'), To: b.number, From: from, DialCallStatus: 'no-answer' },
      ],
      [
        PATHS.callStatus,
        { CallSid: newSid('CA'), To: b.number, From: from, CallStatus: 'completed' },
      ],
      [PATHS.sms, { MessageSid: newSid('SM'), To: b.number, From: from, Body: 'STOP' }],
      [
        PATHS.smsStatus,
        { MessageSid: newSid('SM'), To: from, From: b.number, MessageStatus: 'delivered' },
      ],
    ];
    for (const [path, params] of attempts) {
      expect((await provider(path, params, { signature: 'bm90IGEgc2lnbmF0dXJl' })).statusCode).toBe(
        403,
      );
      expect((await provider(path, params, { signature: null })).statusCode).toBe(403);
      expect((await provider(path, params, { token: 'another-account-token' })).statusCode).toBe(
        403,
      );
    }
    for (const table of [
      'webhook_events',
      'calls',
      'messages',
      'suppressions',
      'contacts',
      'leads',
    ]) {
      expect(await countRows(table, b.tenantId)).toBe(0);
    }
    expect(t.pendingJobs).toHaveLength(0);
  });

  it('refuses a signed event whose fields were changed afterwards', async () => {
    const b = await business();
    const params = { CallSid: newSid('CA'), To: b.number, From: newPhone() };
    const signature = twilioSignature(TEST_TWILIO_TOKEN, `${BASE}${PATHS.voice}`, params);
    const tampered = await provider(PATHS.voice, { ...params, From: newPhone() }, { signature });
    expect(tampered.statusCode).toBe(403);
    expect(await countRows('calls', b.tenantId)).toBe(0);
  });

  it('accepts a correctly signed event without a session or CSRF header', async () => {
    const b = await business();
    const response = await provider(PATHS.voice, {
      CallSid: newSid('CA'),
      To: b.number,
      From: newPhone(),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/xml');
  });
});

describe('incoming calls', () => {
  it('rings the business phone and records the call once', async () => {
    const b = await business({ settings: { ringSeconds: 25 } });
    const from = newPhone();
    const params = { CallSid: newSid('CA'), To: b.number, From: from };
    const first = await provider(PATHS.voice, params);
    // Whoever picks up is asked to press 1 first, so a voicemail cannot take the call.
    expect(first.body).toContain(
      `<Number url="${BASE}${SCREEN}" method="POST">${b.forwardTo}</Number>`,
    );
    expect(first.body).toContain('timeout="25"');
    expect(first.body).toContain(`action="${BASE}${PATHS.dial}"`);
    // A repeated delivery gets the same instructions and no second call.
    const second = await provider(PATHS.voice, params);
    expect(second.body).toBe(first.body);
    const list = await calls(b);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ status: 'ringing', fromNumber: from, reply: null });
  });

  it('hangs up on a number no business owns and stores nothing', async () => {
    const before = t.pendingJobs.length;
    const response = await provider(PATHS.voice, {
      CallSid: newSid('CA'),
      To: newPhone(),
      From: newPhone(),
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('<Hangup/>');
    expect(response.body).not.toContain('<Dial');
    expect(t.pendingJobs).toHaveLength(before);
  });

  it('treats a call as missed at once when there is no phone to ring', async () => {
    const b = await business({ number: { forwardTo: '' } });
    const from = newPhone();
    const response = await provider(PATHS.voice, {
      CallSid: newSid('CA'),
      To: b.number,
      From: from,
    });
    expect(response.body).toContain('<Say>');
    expect(response.body).not.toContain('<Dial');
    expect(await t.runJobs()).toEqual(['recovered', 'sent']);
    expect(t.sender.to(from)).toHaveLength(1);
    expect((await calls(b))[0]).toMatchObject({ status: 'missed', reply: { status: 'sent' } });
  });

  it('records an answered call without a lead or a message', async () => {
    const b = await business();
    const { params } = await missedCall(b, { outcome: 'completed' });
    // The call ending afterwards does not turn an answered call into a missed one.
    await provider(PATHS.callStatus, { ...params, CallStatus: 'completed' });
    expect(await t.runJobs()).toEqual([]);
    expect((await calls(b))[0]).toMatchObject({ status: 'answered', leadId: null, reply: null });
    expect(await countRows('leads', b.tenantId)).toBe(0);
    expect(t.sender.sent).toHaveLength(0);
  });

  it('counts a caller who hung up while it was ringing as missed', async () => {
    const b = await business();
    const from = newPhone();
    const params = { CallSid: newSid('CA'), To: b.number, From: from };
    await provider(PATHS.voice, params);
    await provider(PATHS.callStatus, { ...params, CallStatus: 'completed' });
    expect(await t.runJobs()).toEqual(['recovered', 'sent']);
    expect((await calls(b))[0]).toMatchObject({ status: 'missed' });
  });
});

describe('missed-call recovery', () => {
  it('turns a missed call into a contact, a lead and one text', async () => {
    const b = await business();
    const { from } = await missedCall(b);
    expect(t.pendingJobs.map((job) => job.name)).toEqual(['telephony.recover-call']);
    expect(await t.runJobs()).toEqual(['recovered', 'sent']);

    const sent = t.sender.to(from ?? '');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ channel: 'sms', from: b.number, to: from });
    expect(sent[0]?.body).toContain(b.name);
    expect(sent[0]?.body).toContain('Reply STOP to opt out.');

    const [record] = await calls(b);
    expect(record).toMatchObject({
      status: 'missed',
      isTest: false,
      reply: { status: 'sent', blockedReason: null },
    });
    expect(record?.leadId).toBeTruthy();

    const lead = (await get(b, `/leads/${record?.leadId ?? ''}`)).json<{
      lead: { source: string; status: string };
      timeline: Array<{ type: string }>;
    }>();
    expect(lead.lead).toMatchObject({ source: 'phone', status: 'new' });
    expect(lead.timeline.map((event) => event.type)).toEqual(
      expect.arrayContaining(['lead_created', 'call_missed', 'message_sent']),
    );

    const detail = (await get(b, `/calls/${record?.id ?? ''}`)).json<{
      messages: Array<{
        status: string;
        purpose: string;
        sendLatencyMs: number | null;
        sentAt: string | null;
      }>;
    }>();
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({ status: 'sent', purpose: 'missed_call_reply' });
    // How fast the reply went out is measured and stored. No speed is promised.
    expect(detail.messages[0]?.sendLatencyMs).toEqual(expect.any(Number));
    expect(detail.messages[0]?.sentAt).toBeTruthy();
  });

  it('handles the same provider events three times as one call, one lead and one text', async () => {
    const b = await business();
    const from = newPhone();
    const params = { CallSid: newSid('CA'), To: b.number, From: from };
    for (let round = 0; round < 3; round += 1) {
      await provider(PATHS.voice, { ...params, CallStatus: 'ringing' });
      await provider(PATHS.dial, { ...params, DialCallStatus: 'no-answer' });
      await provider(PATHS.callStatus, { ...params, CallStatus: 'completed' });
    }
    expect(t.pendingJobs).toHaveLength(1);
    const [job] = t.pendingJobs;
    await t.runJobs();
    // The queue may also deliver a job more than once.
    if (job) t.pendingJobs.push(job, job);
    expect(await t.runJobs()).toEqual(['skipped', 'skipped']);

    expect(await countRows('calls', b.tenantId)).toBe(1);
    expect(await countRows('leads', b.tenantId)).toBe(1);
    expect(await countRows('contacts', b.tenantId)).toBe(1);
    expect(await countRows('messages', b.tenantId)).toBe(1);
    expect(t.sender.to(from)).toHaveLength(1);
  });

  it('does not send a message twice when the send job runs again', async () => {
    const b = await business();
    const { from } = await missedCall(b);
    await t.runJobs();
    const [message] = await messagesOf(b.tenantId);
    expect(message?.status).toBe('sent');
    // Find the message id through the call detail and run its job again.
    const [record] = await calls(b);
    const detail = (await get(b, `/calls/${record?.id ?? ''}`)).json<{
      messages: Array<{ id: string }>;
    }>();
    t.pendingJobs.push({
      name: sendMessageJob.name,
      data: { tenantId: b.tenantId, messageId: detail.messages[0]?.id },
    });
    expect(await t.runJobs()).toEqual(['skipped']);
    expect(t.sender.to(from ?? '')).toHaveLength(1);
  });

  it('keeps one lead for a caller who rings again, and limits how often they are texted', async () => {
    const b = await business();
    const from = newPhone();
    await missedCall(b, { from });
    await t.runJobs();
    await missedCall(b, { from });
    expect(await t.runJobs()).toEqual(['recovered']);

    expect(await countRows('calls', b.tenantId)).toBe(2);
    expect(await countRows('leads', b.tenantId)).toBe(1);
    expect(t.sender.to(from)).toHaveLength(1);
    const replies = (await calls(b)).map((item) => item.reply);
    expect(replies).toEqual(
      expect.arrayContaining([
        { status: 'sent', blockedReason: null },
        { status: 'blocked', blockedReason: 'rate_limited' },
      ]),
    );
  });

  it('cannot reply to a withheld number, and says so', async () => {
    const b = await business();
    await missedCall(b, { from: null });
    expect(await t.runJobs()).toEqual(['no_caller_number']);
    expect((await calls(b))[0]).toMatchObject({
      status: 'missed',
      fromNumber: null,
      leadId: null,
      reply: null,
    });
    expect(await countRows('leads', b.tenantId)).toBe(0);
    expect(t.sender.sent).toHaveLength(0);
  });
});

describe('when a reply must not be sent', () => {
  const blocked = async (b: Business, reason: string, from?: string) => {
    const made = await missedCall(b, from ? { from } : {});
    expect(await t.runJobs()).toEqual(['recovered']);
    expect(t.sender.sent).toHaveLength(0);
    const [record] = await calls(b);
    expect(record?.reply).toEqual({ status: 'blocked', blockedReason: reason });
    // The lead is still created: the business can call back.
    expect(record?.leadId).toBeTruthy();
    const [message] = await messagesOf(b.tenantId);
    expect(message).toMatchObject({ status: 'blocked', blocked_reason: reason, sent_at: null });
    return made;
  };

  it('missed-call replies are off until the business switches them on', async () => {
    const owner = await signUp(t);
    expect((await get(owner, '/recovery-settings')).json()).toMatchObject({ enabled: false });
    await blocked(await business({ enabled: false }), 'recovery_disabled');
  });

  it('a business in test mode reaches only its test numbers', async () => {
    const tester = newPhone();
    const b = await business({ mode: 'test', settings: { testRecipients: [tester] } });
    await blocked(b, 'test_mode');
    expect((await calls(b))[0]?.isTest).toBe(true);

    await missedCall(b, { from: tester });
    expect(await t.runJobs()).toEqual(['recovered', 'sent']);
    expect(t.sender.to(tester)).toHaveLength(1);
  });

  it('the number has text messages switched off', async () => {
    await blocked(await business({ number: { smsEnabled: false } }), 'channel_disabled');
  });

  it('the country is unknown, or does not allow the channel', async () => {
    await blocked(await business({ country: null }), 'channel_disabled');
    t.sender.clear();
    // India: text replies are not offered, and WhatsApp is switched off for the platform.
    await blocked(await business({ country: 'IN' }), 'channel_disabled');
  });

  it('the caller has opted out', async () => {
    const b = await business();
    const from = newPhone();
    expect((await send('POST', b, '/suppressions', { address: from })).statusCode).toBe(201);
    await blocked(b, 'suppressed', from);
  });

  it('a night-time reply waits for the morning, once, and goes out then', async () => {
    const b = await business({ timeZone: 'America/New_York' });
    const night = nextNewYorkHour(3);
    fixedNow = night;
    const { from } = await missedCall(b);
    expect(await t.runJobs()).toEqual(['recovered']);
    // A second call the same night is answered by the reply that already waits.
    fixedNow = new Date(night.getTime() + 60 * 60 * 1000);
    await missedCall(b, { from });
    expect(await t.runJobs()).toEqual(['recovered']);
    const statuses = (await messagesOf(b.tenantId)).map((m) => [m.status, m.blocked_reason]);
    expect(statuses).toEqual([
      ['queued', null],
      ['blocked', 'rate_limited'],
    ]);
    expect(t.sender.sent).toHaveLength(0);

    // 7:59 is still night; at 8:00 it goes.
    fixedNow = new Date(night.getTime() + (4 * 60 + 29) * 60 * 1000);
    expect(await t.runJobs()).toEqual([]);
    fixedNow = new Date(night.getTime() + (4 * 60 + 31) * 60 * 1000);
    expect(await t.runJobs()).toEqual(['sent']);
    expect(t.sender.to(from ?? '')).toHaveLength(1);
    expect(t.sender.sent[0]?.body).not.toContain('closed right now');
  });

  it('a waiting night-time reply is dropped when the caller has opted out by the morning', async () => {
    const b = await business({ timeZone: 'America/New_York' });
    fixedNow = nextNewYorkHour(3);
    const { from } = await missedCall(b);
    expect(await t.runJobs()).toEqual(['recovered']);
    await send('POST', b, '/suppressions', { address: from });
    fixedNow = new Date(fixedNow.getTime() + 5 * 60 * 60 * 1000);
    expect(await t.runJobs()).toEqual(['blocked']);
    expect(t.sender.sent).toHaveLength(0);
  });

  it('quiet hours can be switched off by the business for replies to callers', async () => {
    const b = await business({
      timeZone: 'America/New_York',
      settings: { respectQuietHours: false },
    });
    fixedNow = nextNewYorkHour(3);
    await missedCall(b);
    expect(await t.runJobs()).toEqual(['recovered', 'sent']);
  });

  it('the business is closed and chose not to reply when closed', async () => {
    const b = await business({
      timeZone: 'America/New_York',
      settings: { replyAfterHours: false },
    });
    fixedNow = nextNewYorkHour(12);
    await missedCall(b);
    expect(await t.runJobs()).toEqual(['recovered']);
    expect((await calls(b))[0]).toMatchObject({ afterHours: true, reply: null });
    expect(await countRows('messages', b.tenantId)).toBe(0);
    expect(await countRows('leads', b.tenantId)).toBe(1);
  });

  it('uses the closed wording when the business is closed', async () => {
    const b = await business({
      timeZone: 'America/New_York',
      settings: { afterHoursTemplate: 'This is {business}. We are closed. Text us what you need.' },
    });
    fixedNow = nextNewYorkHour(12);
    const { from } = await missedCall(b);
    await t.runJobs();
    expect(t.sender.to(from ?? '')[0]?.body).toBe(
      `This is ${b.name}. We are closed. Text us what you need. Reply STOP to opt out.`,
    );
  });

  it('an opt-out that arrives after the reply was queued still stops it', async () => {
    const b = await business();
    const { from } = await missedCall(b);
    // The recovery step runs and queues the reply. Then the opt-out arrives. Then the send step.
    expect(await t.runJobs(1)).toEqual(['recovered']);
    expect((await messagesOf(b.tenantId))[0]).toMatchObject({ status: 'queued' });
    expect((await send('POST', b, '/suppressions', { address: from })).statusCode).toBe(201);
    expect(await t.runJobs()).toEqual(['blocked']);
    expect((await messagesOf(b.tenantId))[0]).toMatchObject({
      status: 'blocked',
      blocked_reason: 'suppressed',
    });
    expect(t.sender.sent).toHaveLength(0);
  });
});

describe('messages from customers', () => {
  const text = (b: Business, from: string, body: string, sid = newSid('SM')) =>
    provider(PATHS.sms, { MessageSid: sid, To: b.number, From: from, Body: body });

  it('stores a text, opens a lead and shows it on the timeline', async () => {
    const b = await business();
    const from = newPhone();
    const sid = newSid('SM');
    for (let round = 0; round < 3; round += 1) {
      const response = await text(b, from, 'Can you fix a leaking tap this week?', sid);
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain('<Message');
    }
    expect(await countRows('messages', b.tenantId)).toBe(1);
    expect(await countRows('leads', b.tenantId)).toBe(1);
    const leads = (await get(b, '/leads')).json<{
      items: Array<{ id: string; source: string; message: string | null }>;
    }>().items;
    expect(leads[0]).toMatchObject({
      source: 'sms',
      message: 'Can you fix a leaking tap this week?',
    });
    const detail = (await get(b, `/leads/${leads[0]?.id ?? ''}`)).json<{
      timeline: Array<{ type: string; data: Record<string, unknown> }>;
    }>();
    expect(detail.timeline.find((event) => event.type === 'message_received')?.data).toMatchObject({
      body: 'Can you fix a leaking tap this week?',
    });
    // An ordinary message gets no automatic answer in this phase.
    expect(await t.runJobs()).toEqual([]);
  });

  it('joins a reply to the lead the missed call opened', async () => {
    const b = await business();
    const { from } = await missedCall(b);
    await t.runJobs();
    await text(b, from ?? '', 'Yes please, my boiler is making a noise');
    expect(await countRows('leads', b.tenantId)).toBe(1);
    expect(await countRows('contacts', b.tenantId)).toBe(1);
    expect(await countRows('conversations', b.tenantId)).toBe(1);
  });

  it('STOP opts the customer out, confirms once, and blocks later replies', async () => {
    const b = await business();
    const from = newPhone();
    await text(b, from, ' Stop. ');
    expect(await t.runJobs()).toEqual(['sent']);
    const confirmations = t.sender.to(from);
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]?.body).toContain('You will not receive more messages');
    // STOP alone is not a request for work.
    expect(await countRows('leads', b.tenantId)).toBe(0);

    const list = (await get(b, '/suppressions')).json<{
      items: Array<{ id: string; address: string; reason: string }>;
    }>().items;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ address: from, reason: 'stop_keyword' });

    // A second STOP changes nothing and is not confirmed again.
    await text(b, from, 'STOP');
    expect(await t.runJobs()).toEqual([]);
    expect(t.sender.to(from)).toHaveLength(1);
    expect(await countRows('suppressions', b.tenantId)).toBe(1);

    // A later missed call from the same number is recorded, and no text goes out.
    await missedCall(b, { from });
    expect(await t.runJobs()).toEqual(['recovered']);
    expect(t.sender.to(from)).toHaveLength(1);
    expect((await calls(b))[0]?.reply).toEqual({ status: 'blocked', blockedReason: 'suppressed' });

    // The business cannot undo an opt-out the customer made.
    const lifted = await send('DELETE', b, `/suppressions/${list[0]?.id ?? ''}`);
    expect(lifted.statusCode).toBe(409);
  });

  it('makes a manual opt-out the customer’s own when they send STOP, so staff cannot lift it', async () => {
    const b = await business();
    const from = newPhone();
    expect(
      (await send('POST', b, '/suppressions', { channel: 'sms', address: from })).statusCode,
    ).toBe(201);
    await text(b, from, 'STOP');
    expect(await t.runJobs()).toEqual(['sent']);
    expect(t.sender.to(from).at(-1)?.body).toContain('You will not receive more messages');
    const list = (await get(b, '/suppressions')).json<{
      items: Array<{ id: string; reason: string }>;
    }>().items;
    expect(list).toEqual([expect.objectContaining({ reason: 'stop_keyword' })]);
    expect((await send('DELETE', b, `/suppressions/${list[0]?.id ?? ''}`)).statusCode).toBe(409);
  });

  it('START opts the customer back in', async () => {
    const b = await business();
    const from = newPhone();
    await text(b, from, 'unsubscribe');
    await t.runJobs();
    await text(b, from, 'START');
    expect(await t.runJobs()).toEqual(['sent']);
    expect(t.sender.to(from).at(-1)?.body).toContain('again');
    expect((await get(b, '/suppressions')).json<{ items: unknown[] }>().items).toHaveLength(0);
    // The history of the opt-out is kept.
    expect(await countRows('suppressions', b.tenantId)).toBe(1);

    await missedCall(b, { from });
    expect(await t.runJobs()).toEqual(['recovered', 'sent']);
    // START from someone who never opted out does nothing.
    const other = newPhone();
    await text(b, other, 'start');
    expect(await t.runJobs()).toEqual([]);
    expect(t.sender.to(other)).toHaveLength(0);
  });

  it('an opt-out belongs to one business only', async () => {
    const a = await business();
    const b = await business();
    const from = newPhone();
    await text(a, from, 'STOP');
    await t.runJobs();
    await missedCall(b, { from });
    expect(await t.runJobs()).toEqual(['recovered', 'sent']);
    expect(await countRows('suppressions', b.tenantId)).toBe(0);
  });

  it('HELP gets a short answer', async () => {
    const b = await business();
    const from = newPhone();
    await text(b, from, 'help');
    expect(await t.runJobs()).toEqual(['sent']);
    expect(t.sender.to(from)[0]?.body).toContain('reply STOP to opt out');
    expect(await countRows('leads', b.tenantId)).toBe(0);
  });

  it('ignores WhatsApp while it is switched off, and a text to an unknown number', async () => {
    const b = await business();
    const from = newPhone();
    const whatsapp = await provider(PATHS.sms, {
      MessageSid: newSid('SM'),
      To: `whatsapp:${b.number}`,
      From: `whatsapp:${from}`,
      Body: 'Hello',
    });
    expect(whatsapp.statusCode).toBe(200);
    expect(await countRows('messages', b.tenantId)).toBe(0);
    const unknown = await provider(PATHS.sms, {
      MessageSid: newSid('SM'),
      To: newPhone(),
      From: from,
      Body: 'Hello',
    });
    expect(unknown.statusCode).toBe(200);
    expect(await countRows('contacts', b.tenantId)).toBe(0);
  });
});

describe('delivery reports', () => {
  const report = (
    b: Business,
    to: string,
    sid: string,
    status: string,
    extra: Record<string, string> = {},
  ) =>
    provider(PATHS.smsStatus, {
      MessageSid: sid,
      MessageStatus: status,
      To: to,
      From: b.number,
      ...extra,
    });

  it('adds a delivery record and leaves the message itself alone', async () => {
    const b = await business();
    const { from } = await missedCall(b);
    await t.runJobs();
    const [before] = await messagesOf(b.tenantId);
    const sid = before?.provider_message_id ?? '';
    expect(sid).not.toBe('');

    for (let round = 0; round < 3; round += 1) {
      expect((await report(b, from ?? '', sid, 'delivered')).statusCode).toBe(200);
    }
    expect(await countRows('message_deliveries', b.tenantId)).toBe(1);
    const [after] = await messagesOf(b.tenantId);
    expect(after).toMatchObject({
      status: 'delivered',
      body: before?.body,
      sent_at: before?.sent_at,
      send_latency_ms: before?.send_latency_ms,
      provider_message_id: sid,
    });

    // A late "sent" report is recorded and does not move the message backwards.
    await report(b, from ?? '', sid, 'sent');
    expect(await countRows('message_deliveries', b.tenantId)).toBe(2);
    expect((await messagesOf(b.tenantId))[0]?.status).toBe('delivered');
    expect(t.sender.sent).toHaveLength(1);
  });

  it('marks a message the network could not deliver as failed', async () => {
    const b = await business();
    const { from } = await missedCall(b);
    await t.runJobs();
    const sid = (await messagesOf(b.tenantId))[0]?.provider_message_id ?? '';
    await report(b, from ?? '', sid, 'undelivered', { ErrorCode: '30003' });
    expect((await messagesOf(b.tenantId))[0]?.status).toBe('failed');
    expect((await calls(b))[0]?.reply).toEqual({ status: 'failed', blockedReason: null });
  });

  it('ignores a report about a message it never sent, or one sent by another business', async () => {
    const a = await business();
    const b = await business();
    const { from } = await missedCall(a);
    await t.runJobs();
    const sid = (await messagesOf(a.tenantId))[0]?.provider_message_id ?? '';
    // The same provider id, but reported for another business's number.
    expect((await report(b, from ?? '', sid, 'undelivered')).statusCode).toBe(200);
    expect((await report(a, from ?? '', newSid('SM'), 'delivered')).statusCode).toBe(200);
    expect(await countRows('message_deliveries', a.tenantId)).toBe(0);
    expect(await countRows('message_deliveries', b.tenantId)).toBe(0);
    expect((await messagesOf(a.tenantId))[0]?.status).toBe('sent');
  });
});

describe('when the provider fails', () => {
  it('does not resend when it cannot know whether the message went out', async () => {
    const b = await business();
    await missedCall(b);
    t.sender.failWith = new ChannelError('No answer', { outcome: 'unknown' });
    expect(await t.runJobs()).toEqual(['recovered', 'unconfirmed']);
    expect((await calls(b))[0]?.reply).toEqual({ status: 'unconfirmed', blockedReason: null });
    t.sender.failWith = null;
    const [record] = await calls(b);
    const detail = (await get(b, `/calls/${record?.id ?? ''}`)).json<{
      messages: Array<{ id: string }>;
    }>();
    t.pendingJobs.push({
      name: sendMessageJob.name,
      data: { tenantId: b.tenantId, messageId: detail.messages[0]?.id },
    });
    expect(await t.runJobs()).toEqual(['skipped']);
    expect(t.sender.sent).toHaveLength(0);
  });

  it('tries again after a refusal that may pass, and sends once', async () => {
    const b = await business();
    const { from } = await missedCall(b);
    expect(await t.runJobs(1)).toEqual(['recovered']);
    const [job] = t.pendingJobs;
    t.sender.failWith = new ChannelError('Busy', { outcome: 'not_sent', retryable: true });
    await expect(t.runJobs()).rejects.toThrow('Busy');
    expect((await messagesOf(b.tenantId))[0]?.status).toBe('queued');
    t.sender.failWith = null;
    if (job) t.pendingJobs.push(job);
    expect(await t.runJobs()).toEqual(['sent']);
    expect(t.sender.to(from ?? '')).toHaveLength(1);
  });

  it('records a final refusal as failed', async () => {
    const b = await business();
    await missedCall(b);
    t.sender.failWith = new ChannelError('Not a mobile number', {
      outcome: 'not_sent',
      code: '21614',
    });
    expect(await t.runJobs()).toEqual(['recovered', 'failed']);
    expect((await calls(b))[0]?.reply).toEqual({ status: 'failed', blockedReason: null });
  });
});

describe('which business an event belongs to', () => {
  it('is decided by the called number, and each business sees only its own calls', async () => {
    const a = await business();
    const b = await business();
    const from = newPhone();
    await missedCall(a, { from });
    await missedCall(b, { from });
    await t.runJobs();

    const [callA] = await calls(a);
    const [callB] = await calls(b);
    expect(await calls(a)).toHaveLength(1);
    expect(await calls(b)).toHaveLength(1);
    expect(callA?.id).not.toBe(callB?.id);
    expect(callA?.contactId).not.toBe(callB?.contactId);
    expect(
      t.sender
        .to(from)
        .map((message) => message.from)
        .sort(),
    ).toEqual([a.number, b.number].sort());

    // One business cannot open the other's call, with its own session or under its own address.
    expect((await get(a, `/calls/${callB?.id ?? ''}`)).statusCode).toBe(404);
    expect((await get(b, `/calls/${callA?.id ?? ''}`, a)).statusCode).toBe(404);
  });

  it('a call id reused for another number cannot touch the first call', async () => {
    const a = await business();
    const b = await business();
    const callSid = newSid('CA');
    const from = newPhone();
    await provider(PATHS.voice, { CallSid: callSid, To: a.number, From: from });
    // The same provider call id, signed, but addressed to a different business.
    await provider(PATHS.dial, {
      CallSid: callSid,
      To: b.number,
      From: from,
      DialCallStatus: 'no-answer',
    });
    expect((await calls(a))[0]?.status).toBe('ringing');
    expect(await calls(b)).toHaveLength(0);
    expect(t.pendingJobs).toHaveLength(0);
  });
});

describe('telephony settings', () => {
  it('adds, changes and removes a number, and tells the business where to point it', async () => {
    const owner = await signUp(t);
    const number = newPhone();
    const added = await send('POST', owner, '/phone-numbers', {
      number: number.replace('+1628', '+1 (628) '),
      label: 'Office',
    });
    expect(added.statusCode).toBe(201);
    const id = added.json<{ id: string }>().id;
    expect(added.json()).toMatchObject({ number, forwardTo: null, smsEnabled: true });

    const list = (await get(owner, '/phone-numbers')).json<{
      items: unknown[];
      webhooks: { voice: string; sms: string; status: string };
    }>();
    expect(list.items).toHaveLength(1);
    expect(list.webhooks).toEqual({
      voice: `${BASE}${PATHS.voice}`,
      sms: `${BASE}${PATHS.sms}`,
      status: `${BASE}${PATHS.callStatus}`,
    });

    const forwardTo = newPhone();
    const changed = await send('PUT', owner, `/phone-numbers/${id}`, {
      label: 'Front desk',
      forwardTo,
      smsEnabled: false,
    });
    expect(changed.json()).toMatchObject({ label: 'Front desk', forwardTo, smsEnabled: false });
    expect(
      (await send('PUT', owner, `/phone-numbers/${id}`, { label: 'Loop', forwardTo: number }))
        .statusCode,
    ).toBe(422);

    expect((await send('DELETE', owner, `/phone-numbers/${id}`)).statusCode).toBe(200);
    expect((await send('DELETE', owner, `/phone-numbers/${id}`)).statusCode).toBe(404);
    expect(await auditActions({ tenantId: owner.tenantId })).toEqual(
      expect.arrayContaining([
        'phone_number.added',
        'phone_number.updated',
        'phone_number.removed',
      ]),
    );
  });

  it('a number belongs to one business, and one with history cannot be removed', async () => {
    const a = await business();
    const other = await signUp(t);
    const taken = await send('POST', other, '/phone-numbers', { number: a.number, label: 'Mine' });
    expect(taken.statusCode).toBe(409);
    expect(
      (await send('POST', a, '/phone-numbers', { number: a.number, label: 'Again' })).statusCode,
    ).toBe(409);
    expect(
      (await send('POST', other, '/phone-numbers', { number: '555-1234', label: 'Bad' }))
        .statusCode,
    ).toBe(400);

    await missedCall(a);
    await t.runJobs();
    expect((await send('DELETE', a, `/phone-numbers/${a.numberId}`)).statusCode).toBe(422);
    // Another business cannot change or remove it either.
    expect((await send('DELETE', other, `/phone-numbers/${a.numberId}`)).statusCode).toBe(404);
    expect(
      (await send('PUT', other, `/phone-numbers/${a.numberId}`, { label: 'Stolen' })).statusCode,
    ).toBe(404);
  });

  it('saves missed-call reply settings and shows the rules that apply', async () => {
    const owner = await signUp(t);
    await setBusinessForTest(owner.tenantId, { country: 'GB' });
    const saved = await send('PUT', owner, '/recovery-settings', {
      enabled: true,
      missedCallTemplate: 'Hello from {business}. Sorry we missed you. Text us back.',
      ringSeconds: 30,
      testRecipients: ['+44 7700 900123'],
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      enabled: true,
      ringSeconds: 30,
      replyAfterHours: true,
      respectQuietHours: true,
      testRecipients: ['+447700900123'],
      quietHours: { start: '21:00', end: '08:00' },
      // WhatsApp is allowed in the country but switched off for the platform.
      availableChannels: ['sms'],
    });
    expect((await get(owner, '/recovery-settings')).json()).toMatchObject({ ringSeconds: 30 });
    expect((await send('PUT', owner, '/recovery-settings', { ringSeconds: 5 })).statusCode).toBe(
      400,
    );
    expect(
      (await send('PUT', owner, '/recovery-settings', { missedCallTemplate: 'Hi' })).statusCode,
    ).toBe(400);
    expect(await auditActions({ tenantId: owner.tenantId })).toContain('recovery_settings.updated');
  });

  it('lets the team record and correct an opt-out', async () => {
    const owner = await signUp(t);
    const address = newPhone();
    const added = await send('POST', owner, '/suppressions', { address });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ address, channel: 'sms', reason: 'manual' });
    expect((await send('POST', owner, '/suppressions', { address })).statusCode).toBe(409);
    const id = added.json<{ id: string }>().id;
    expect((await send('DELETE', owner, `/suppressions/${id}`)).statusCode).toBe(200);
    expect((await send('DELETE', owner, `/suppressions/${id}`)).statusCode).toBe(404);
    expect((await get(owner, '/suppressions')).json<{ items: unknown[] }>().items).toHaveLength(0);
  });

  it('pages through calls and filters by outcome', async () => {
    const b = await business();
    await missedCall(b);
    await missedCall(b, { outcome: 'completed' });
    await missedCall(b);
    await t.runJobs();
    const first = (await get(b, '/calls?limit=2')).json<{
      items: Array<{ id: string }>;
      nextCursor: string | null;
    }>();
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    const second = (
      await get(b, `/calls?limit=2&cursor=${encodeURIComponent(first.nextCursor ?? '')}`)
    ).json<{ items: Array<{ id: string }>; nextCursor: string | null }>();
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(3);
    expect(
      (await get(b, '/calls?status=answered')).json<{ items: unknown[] }>().items,
    ).toHaveLength(1);
    expect((await get(b, '/calls?cursor=nonsense')).statusCode).toBe(400);
  });

  it('allows each role only what it needs', async () => {
    const b = await business();
    const dispatcher = await addMember(t, b, 'dispatcher');
    const technician = await addMember(t, b, 'technician');
    const analyst = await addMember(t, b, 'analyst');
    const outsider = await signUp(t);

    expect((await get(b, '/calls', dispatcher)).statusCode).toBe(200);
    expect((await get(b, '/suppressions', dispatcher)).statusCode).toBe(200);
    expect((await get(b, '/recovery-settings', dispatcher)).statusCode).toBe(200);
    expect(
      (await send('POST', b, '/suppressions', { address: newPhone() }, dispatcher)).statusCode,
    ).toBe(201);
    expect((await get(b, '/phone-numbers', dispatcher)).statusCode).toBe(403);
    expect(
      (await send('PUT', b, '/recovery-settings', { enabled: false }, dispatcher)).statusCode,
    ).toBe(403);
    expect(
      (await send('POST', b, '/phone-numbers', { number: newPhone(), label: 'X' }, dispatcher))
        .statusCode,
    ).toBe(403);

    for (const member of [technician, analyst]) {
      expect((await get(b, '/calls', member)).statusCode).toBe(403);
      expect((await get(b, '/suppressions', member)).statusCode).toBe(403);
      expect((await get(b, '/phone-numbers', member)).statusCode).toBe(403);
    }
    for (const path of ['/calls', '/phone-numbers', '/recovery-settings', '/suppressions']) {
      expect((await get(b, path, outsider)).statusCode).toBe(404);
      expect((await call(t, 'GET', `${api(b)}${path}`)).statusCode).toBe(401);
    }
  });
});
