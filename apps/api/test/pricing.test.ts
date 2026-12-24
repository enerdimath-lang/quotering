import { withAdmin } from '@quotering/db/testing';
import type {
  Estimate,
  PricingRulesVersion,
  PublicQuote,
  Quote,
  QuoteDetail,
  SendQuoteResponse,
} from '@quotering/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, signUp, type Actor, type TestApp } from './helpers';
import { auditActions, messagesOf, setBusinessForTest } from './support';

let t: TestApp;
const START = new Date('2027-03-08T15:00:00Z');
let fixedNow = START;
const DAY = 24 * 60 * 60 * 1000;
const later = (days: number) => new Date(START.getTime() + days * DAY);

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
});

// Business numbers are unique across the whole database, and the test database keeps its rows
// between runs. So each test file has a number range of its own, and starts from the clock
// instead of a random place: two runs would have to start 700,000 seconds apart to overlap.
let counter = Math.floor(Date.now() / 1000) % 700000;
const newPhone = () => `+1212${String(7000000 + (counter += 1)).padStart(7, '0')}`;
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
  name: string;
  slug: string;
  /** A fixed price of 120.00. */
  tapRepair: string;
  /** Priced only after an inspection. */
  repipe: string;
}

/** A live US business with a pricebook. `withNumber` gives it a number to text from. */
async function business(options: { withNumber?: boolean } = {}): Promise<Business> {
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
  await setBusinessForTest(owner.tenantId, { mode: 'live' });
  const price = async (body: Record<string, unknown>) => {
    const response = await send('POST', owner, '/price-items', body);
    expect(response.statusCode).toBe(201);
    return response.json<{ id: string }>().id;
  };
  const tapRepair = await price({ name: 'Tap repair', kind: 'fixed', amountCents: 12_000 });
  const repipe = await price({ name: 'Repipe', kind: 'quote_required' });
  if (options.withNumber) {
    const added = await send('POST', owner, '/phone-numbers', {
      number: newPhone(),
      label: 'Main',
      forwardTo: newPhone(),
    });
    expect(added.statusCode).toBe(201);
  }
  const slug = await withAdmin(async (admin) => {
    const result = await admin.query('select slug from tenants where id = $1', [owner.tenantId]);
    return (result.rows[0] as { slug: string }).slug;
  });
  return { ...owner, name, slug, tapRepair, repipe };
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

const rulesOf = async (b: Actor) => (await get(b, '/pricing-rules')).json<PricingRulesVersion>();
async function saveRules(b: Actor, changes: Record<string, unknown>, as: Actor = b) {
  const current = (await rulesOf(b)).rules;
  return send('PUT', b, '/pricing-rules', { ...current, ...changes }, as);
}

const LINES = [
  { description: 'Replace kitchen tap', quantity: 2.5, unitAmountCents: 1999 },
  { description: 'Permit', quantity: 1, unitAmountCents: 5000, taxable: false },
];
async function draft(b: Actor, overrides: Record<string, unknown> = {}, as: Actor = b) {
  const leadId = (overrides.leadId as string | undefined) ?? (await lead(b)).id;
  return send(
    'POST',
    b,
    '/quotes',
    { leadId, lines: LINES, idempotencyKey: newKey(), ...overrides },
    as,
  );
}
const quoteOf = async (b: Actor, id: string) =>
  (await get(b, `/quotes/${id}`)).json<QuoteDetail>().quote;
const tokenOf = (link: string) => link.split('/').at(-1) ?? '';
const page = (slug: string, token: string) =>
  call(t, 'GET', `/api/v1/public/b/${slug}/quote`, { headers: { 'x-link-token': token } });
const decide = (slug: string, token: string, body: unknown) =>
  call(t, 'POST', `/api/v1/public/b/${slug}/quote/decision`, {
    headers: { 'x-link-token': token },
    body,
  });

describe('pricing rules', () => {
  it('starts from defaults and keeps every saved version', async () => {
    const b = await business();
    const first = await rulesOf(b);
    expect(first).toMatchObject({ version: 0, currency: 'USD', savedAt: null });
    expect(first.rules).toMatchObject({ minimumChargeCents: 0, taxRateBps: 0, zones: [] });

    const saved = await saveRules(b, { minimumChargeCents: 9500, taxRateBps: 825 });
    expect(saved.statusCode).toBe(200);
    expect(saved.json<PricingRulesVersion>()).toMatchObject({
      version: 1,
      savedByName: 'Olivia Owner',
    });
    // Saving the same rules again adds nothing.
    expect((await saveRules(b, {})).json<PricingRulesVersion>().version).toBe(1);
    expect((await saveRules(b, { taxRateBps: 900 })).json<PricingRulesVersion>().version).toBe(2);

    const history = (await get(b, '/pricing-rules/versions')).json<{
      items: Array<{ version: number }>;
    }>();
    expect(history.items.map((item) => item.version)).toEqual([2, 1]);
    expect(
      (await auditActions({ tenantId: b.tenantId })).filter(
        (action) => action === 'pricing.rules_changed',
      ),
    ).toHaveLength(2);
  });

  it('refuses rules that make no sense', async () => {
    const b = await business();
    for (const changes of [
      { minimumChargeCents: -1 },
      { taxRateBps: 5000 },
      { complexityPercent: { simple: 100, standard: 100, complex: 900 } },
      {
        zones: [
          { name: 'A', prefixes: ['100'], adjustmentPercent: 0 },
          { name: 'B', prefixes: ['100'], adjustmentPercent: 5 },
        ],
      },
    ]) {
      expect((await saveRules(b, changes)).statusCode, JSON.stringify(changes)).toBe(400);
    }
    expect((await rulesOf(b)).version).toBe(0);
  });

  it('is closed to roles without pricing access and to other businesses', async () => {
    const b = await business();
    const other = await business();
    const admin = await addMember(t, b, 'admin');
    const dispatcher = await addMember(t, b, 'dispatcher');
    const technician = await addMember(t, b, 'technician');

    expect((await saveRules(b, { taxRateBps: 700 }, admin)).statusCode).toBe(200);
    // A dispatcher writes quotes, so they may see prices. Only managers change them.
    for (const [member, reading] of [
      [dispatcher, 200],
      [technician, 403],
    ] as const) {
      expect((await get(b, '/price-items', member)).statusCode).toBe(reading);
      expect((await get(b, '/pricing-rules', member)).statusCode).toBe(reading);
      expect((await get(b, '/pricing-rules/versions', member)).statusCode).toBe(reading);
      expect((await send('PUT', b, '/pricing-rules', {}, member)).statusCode).toBe(403);
    }
    expect((await get(b, '/pricing-rules', other)).statusCode).toBe(404);
    expect((await send('PUT', b, '/pricing-rules', {}, other)).statusCode).toBe(404);
    expect((await rulesOf(other)).version).toBe(0);
    expect((await rulesOf(b)).rules.taxRateBps).toBe(700);
  });
});

describe('estimates', () => {
  const estimate = (b: Actor, body: Record<string, unknown>, as: Actor = b) =>
    send('POST', b, '/estimates', body, as);

  it('gives an indicative range, and the same one for the same inputs', async () => {
    const b = await business();
    const customer = await lead(b);
    const body = { leadId: customer.id, lines: [{ priceItemId: b.tapRepair, quantity: 1 }] };
    const first = await estimate(b, body);
    expect(first.statusCode).toBe(201);
    const result = first.json<Estimate>();
    expect(result).toMatchObject({
      indicative: true,
      outcome: 'range',
      currency: 'USD',
      rulesVersion: 1,
      lowCents: 12_000,
      highCents: 12_000,
      totalLowCents: 12_000,
      createdByName: 'Olivia Owner',
    });
    expect(result.notice).toMatch(/^Indicative price/);

    const again = (await estimate(b, body)).json<Estimate>();
    const amounts = ({ id: _id, createdAt: _at, ...rest }: Estimate) => rest;
    expect(amounts(again)).toEqual(amounts(result));
  });

  it('keeps an old estimate on the rules it was made with', async () => {
    const b = await business();
    const customer = await lead(b);
    const body = { leadId: customer.id, lines: [{ priceItemId: b.tapRepair, quantity: 1 }] };
    const before = (await estimate(b, body)).json<Estimate>();

    expect((await saveRules(b, { minimumChargeCents: 20_000, taxRateBps: 1000 })).statusCode).toBe(
      200,
    );
    const after = (await estimate(b, body)).json<Estimate>();
    expect(after).toMatchObject({
      rulesVersion: 2,
      lowCents: 20_000,
      taxLowCents: 2000,
      totalLowCents: 22_000,
      minimumApplied: true,
    });

    const listed = (await get(b, `/leads/${customer.id}/estimates`)).json<{ items: Estimate[] }>();
    const kept = listed.items.find((item) => item.id === before.id);
    expect(kept).toMatchObject({ rulesVersion: 1, lowCents: 12_000, totalLowCents: 12_000 });
    expect(listed.items).toHaveLength(2);
  });

  it('applies the zone of the lead’s postal code, not one sent by the caller', async () => {
    const b = await business();
    await saveRules(b, {
      zones: [{ name: 'Manhattan', prefixes: ['100'], adjustmentPercent: 25 }],
      unknownZone: 'needs_inspection',
    });
    const inside = await lead(b, { postalCode: '10001' });
    const outside = await lead(b, { postalCode: '94105' });
    const lines = [{ priceItemId: b.tapRepair, quantity: 1 }];
    expect(
      (await estimate(b, { leadId: inside.id, lines, postalCode: '94105' })).json<Estimate>(),
    ).toMatchObject({ zone: 'Manhattan', lowCents: 15_000 });
    expect((await estimate(b, { leadId: outside.id, lines })).json<Estimate>()).toMatchObject({
      outcome: 'needs_inspection',
      reasons: ['unknown_zone'],
      lowCents: null,
      totalHighCents: null,
    });
  });

  it('asks for an inspection when an item has no price or nothing is priced', async () => {
    const b = await business();
    const customer = await lead(b);
    const mixed = await estimate(b, {
      leadId: customer.id,
      lines: [
        { priceItemId: b.tapRepair, quantity: 1 },
        { priceItemId: b.repipe, quantity: 1 },
      ],
    });
    expect(mixed.json<Estimate>()).toMatchObject({
      outcome: 'needs_inspection',
      reasons: ['quote_required_item'],
      indicative: true,
      breakdown: [],
    });
    expect((await estimate(b, { leadId: customer.id })).json<Estimate>().reasons).toEqual([
      'nothing_priced',
    ]);
  });

  it('refuses prices and leads that are not the business’s own, and bad quantities', async () => {
    const b = await business();
    const other = await business();
    const customer = await lead(b);
    const lines = (priceItemId: string, quantity = 1) => [{ priceItemId, quantity }];
    expect(
      (await estimate(b, { leadId: customer.id, lines: lines(other.tapRepair) })).statusCode,
    ).toBe(404);
    expect(
      (await estimate(other, { leadId: customer.id, lines: lines(other.tapRepair) })).statusCode,
    ).toBe(404);
    expect(
      (await estimate(b, { leadId: customer.id, lines: lines(b.tapRepair, -1) })).statusCode,
    ).toBe(400);
    expect(
      (await estimate(b, { leadId: customer.id, lines: lines(b.tapRepair, 1.234) })).statusCode,
    ).toBe(400);
    expect(
      (
        await estimate(b, {
          leadId: customer.id,
          lines: [...lines(b.tapRepair), ...lines(b.tapRepair)],
        })
      ).statusCode,
    ).toBe(400);
    expect((await get(b, `/leads/${customer.id}/estimates`)).json()).toEqual({ items: [] });
    expect((await get(b, `/leads/${customer.id}/estimates`, other)).statusCode).toBe(404);
  });

  it('lets a dispatcher estimate, but not an analyst or a technician', async () => {
    const b = await business();
    const customer = await lead(b);
    const body = { leadId: customer.id, lines: [{ priceItemId: b.tapRepair, quantity: 1 }] };
    expect((await estimate(b, body, await addMember(t, b, 'dispatcher'))).statusCode).toBe(201);
    for (const role of ['analyst', 'technician'] as const) {
      const member = await addMember(t, b, role);
      expect((await estimate(b, body, member)).statusCode).toBe(403);
      expect((await get(b, `/leads/${customer.id}/estimates`, member)).statusCode).toBe(403);
    }
  });
});

describe('quotes', () => {
  it('starts a draft with exact totals, once per request key, numbered per business', async () => {
    const b = await business();
    await saveRules(b, { taxRateBps: 825 });
    const customer = await lead(b);
    const key = newKey();
    const created = await draft(b, { leadId: customer.id, idempotencyKey: key, notes: ' ' });
    expect(created.statusCode).toBe(201);
    const detail = created.json<QuoteDetail>();
    expect(detail.quote).toMatchObject({
      number: 1,
      status: 'draft',
      version: 1,
      totalCents: 10_410,
      currency: 'USD',
      contactName: 'Casey Customer',
      needsApproval: false,
      sentAt: null,
    });
    expect(detail.versions).toHaveLength(1);
    expect(detail.versions[0]).toMatchObject({
      version: 1,
      subtotalCents: 9998,
      taxRateBps: 825,
      taxCents: 412,
      totalCents: 10_410,
      notes: null,
      createdByName: 'Olivia Owner',
    });
    expect(detail.versions[0]?.lines.map((line) => line.totalCents)).toEqual([4998, 5000]);

    const repeat = await draft(b, { leadId: customer.id, idempotencyKey: key });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json<QuoteDetail>().quote.id).toBe(detail.quote.id);

    // Three drafts at once get three different numbers.
    const together = await Promise.all([1, 2, 3].map(() => draft(b, { leadId: customer.id })));
    expect(together.map((response) => response.statusCode)).toEqual([201, 201, 201]);
    expect(together.map((response) => response.json<QuoteDetail>().quote.number).sort()).toEqual([
      2, 3, 4,
    ]);
    expect((await business().then((other) => draft(other))).json<QuoteDetail>().quote.number).toBe(
      1,
    );
  });

  it('validates the lines', async () => {
    const b = await business();
    const leadId = (await lead(b)).id;
    for (const lines of [
      [],
      [{ description: 'x', quantity: 1, unitAmountCents: 100 }],
      [{ description: 'Work', quantity: 0, unitAmountCents: 100 }],
      [{ description: 'Work', quantity: 1, unitAmountCents: -5 }],
      [{ description: 'Work', quantity: 1, unitAmountCents: 10.5 }],
    ]) {
      expect((await draft(b, { leadId, lines })).statusCode, JSON.stringify(lines)).toBe(400);
    }
    expect((await get(b, '/quotes')).json<{ items: Quote[] }>().items).toHaveLength(0);
  });

  it('are found by customer or number, and listed in pages', async () => {
    const b = await business();
    const casey = await lead(b, { name: 'Casey 100% Customer' });
    const robin = await lead(b, { name: 'Robin Other' });
    for (let index = 0; index < 51; index += 1) await draft(b, { leadId: casey.id });
    await draft(b, { leadId: robin.id });
    const list = async (query: string) =>
      (await get(b, `/quotes${query}`)).json<{
        items: Array<{ id: string; number: number; contactName: string }>;
        nextCursor: string | null;
      }>();
    const first = await list('');
    expect(first.items).toHaveLength(50);
    const second = await list(`?cursor=${encodeURIComponent(first.nextCursor ?? '')}`);
    expect(second.nextCursor).toBeNull();
    // All were changed at the same moment, and still none is missed or repeated.
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(52);
    expect((await list('?q=robin')).items.map((item) => item.contactName)).toEqual(['Robin Other']);
    expect((await list('?q=7')).items.map((item) => item.number)).toEqual([7]);
    // The sign is searched for as it is, not as "anything".
    expect((await list(`?q=${encodeURIComponent('r%o')}`)).items).toEqual([]);
    expect((await get(b, '/quotes?cursor=nonsense')).statusCode).toBe(400);
  });

  it('keeps its currency when the business changes to another one', async () => {
    const b = await business();
    const before = (await draft(b)).json<QuoteDetail>().quote;
    expect(before.currency).toBe('USD');
    const setCurrency = (currency: string) =>
      withAdmin((admin) =>
        admin.query('update business_profiles set currency = $2 where tenant_id = $1', [
          b.tenantId,
          currency,
        ]),
      );
    await setCurrency('CAD');
    expect((await quoteOf(b, before.id)).currency).toBe('USD');
    const sent = (await send('POST', b, `/quotes/${before.id}/send`, {})).json<SendQuoteResponse>();
    const page = await call(t, 'GET', `/api/v1/public/b/${b.slug}/quote`, {
      headers: { 'x-link-token': tokenOf(sent.link) },
    });
    expect(page.json()).toMatchObject({ currency: 'USD' });
    expect((await draft(b)).json<QuoteDetail>().quote.currency).toBe('CAD');
  });

  it('keeps every version when a quote is changed', async () => {
    const b = await business();
    const quote = (await draft(b)).json<QuoteDetail>().quote;
    const revised = await send('PUT', b, `/quotes/${quote.id}`, {
      lines: [{ description: 'Replace both taps', quantity: 2, unitAmountCents: 9000 }],
      notes: 'Includes fittings.',
    });
    expect(revised.statusCode).toBe(200);
    const detail = revised.json<QuoteDetail>();
    expect(detail.quote).toMatchObject({ version: 2, totalCents: 18_000, status: 'draft' });
    expect(detail.versions.map((version) => [version.version, version.totalCents])).toEqual([
      [2, 18_000],
      [1, 9998],
    ]);
    expect(detail.versions[1]?.lines.map((line) => line.description)).toEqual([
      'Replace kitchen tap',
      'Permit',
    ]);
    expect(detail.versions[0]?.notes).toBe('Includes fittings.');
  });

  it('cannot send a quote above the limit until someone with the right has approved it', async () => {
    const b = await business();
    await saveRules(b, { approvalThresholdCents: 50_000 });
    const dispatcher = await addMember(t, b, 'dispatcher');
    const admin = await addMember(t, b, 'admin');
    const big = [{ description: 'New boiler', quantity: 1, unitAmountCents: 60_000 }];
    const quote = (await draft(b, { lines: big }, dispatcher)).json<QuoteDetail>().quote;
    expect(quote).toMatchObject({ status: 'draft', needsApproval: true });
    const act = (path: string, as: Actor = dispatcher) =>
      send('POST', b, `/quotes/${quote.id}/${path}`, {}, as);

    const refused = await act('send');
    expect(refused.statusCode).toBe(422);
    expect(refused.json<{ error: { message: string } }>().error.message).toMatch(/approved first/);
    // Whoever wrote it cannot approve it without the right, and the owner cannot send it either.
    expect((await act('approve')).statusCode).toBe(403);
    expect((await act('send', b)).statusCode).toBe(422);

    expect((await act('request-approval')).json<QuoteDetail>().quote.status).toBe(
      'pending_approval',
    );
    expect((await act('send')).statusCode).toBe(422);
    expect(
      (await get(b, '/quotes?status=pending_approval')).json<{ items: Quote[] }>().items,
    ).toHaveLength(1);

    const approved = (await act('approve', admin)).json<QuoteDetail>().quote;
    expect(approved).toMatchObject({
      status: 'approved',
      needsApproval: false,
      approvedByName: 'Test admin',
    });
    expect(await quoteOf(b, quote.id)).toMatchObject({ status: 'approved' });

    // The approval was for that version. A changed quote needs it again.
    const changed = await send(
      'PUT',
      b,
      `/quotes/${quote.id}`,
      { lines: [{ description: 'Bigger boiler', quantity: 1, unitAmountCents: 90_000 }] },
      dispatcher,
    );
    expect(changed.json<QuoteDetail>().quote).toMatchObject({
      status: 'draft',
      needsApproval: true,
      approvedByName: null,
    });
    expect((await act('send')).statusCode).toBe(422);
    expect((await act('approve', admin)).statusCode).toBe(200);
    expect((await act('send')).statusCode).toBe(200);
    expect(await auditActions({ tenantId: b.tenantId })).toEqual(
      expect.arrayContaining(['quote.created', 'quote.revised', 'quote.approved', 'quote.sent']),
    );
  });

  it('sends a quote under the limit without approval', async () => {
    const b = await business();
    await saveRules(b, { approvalThresholdCents: 50_000 });
    const quote = (await draft(b)).json<QuoteDetail>().quote;
    expect(quote.needsApproval).toBe(false);
    expect((await send('POST', b, `/quotes/${quote.id}/request-approval`, {})).statusCode).toBe(
      422,
    );
    expect((await send('POST', b, `/quotes/${quote.id}/send`, {})).statusCode).toBe(200);
  });

  it('texts the link when the rules allow, and always gives it to staff', async () => {
    const b = await business({ withNumber: true });
    const phone = newPhone();
    const customer = await lead(b, { phone });
    const quote = (await draft(b, { leadId: customer.id })).json<QuoteDetail>().quote;
    const sent = (await send('POST', b, `/quotes/${quote.id}/send`, {})).json<SendQuoteResponse>();
    expect(sent.delivery).toBe('queued');
    expect(sent.link).toMatch(new RegExp(`^${t.config.WEB_ORIGIN}/q/${b.slug}/[\\w-]{43}$`));
    expect(sent.quote).toMatchObject({
      status: 'sent',
      sentAt: START.toISOString(),
      validUntil: later(30).toISOString(),
    });

    // The reminder waits for its day; the text goes now.
    const reminder = t.pendingJobs.find((job) => job.name === 'quote.follow-up');
    expect(reminder?.startAfter?.toISOString()).toBe(later(3).toISOString());
    await t.runJobs(1);
    expect(t.sender.to(phone).map((message) => message.body)).toEqual([
      `${b.name}: your quote is ready. See it and accept or decline here: ${sent.link}`,
    ]);
    const timeline = (await get(b, `/leads/${customer.id}`)).json<{
      timeline: Array<{ type: string }>;
    }>().timeline;
    expect(timeline.map((event) => event.type)).toContain('quote_sent');
    // Only a hash of the link is kept.
    const stored = await withAdmin(async (admin) => {
      const result = await admin.query('select token_hash from quotes where id = $1', [quote.id]);
      return (result.rows[0] as { token_hash: string }).token_hash;
    });
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(sent.link).not.toContain(stored);
  });

  it('holds the text back without the customer’s agreement or a number, and says so', async () => {
    const b = await business({ withNumber: true });
    const silent = await lead(b, { consent: false });
    const quote = (await draft(b, { leadId: silent.id })).json<QuoteDetail>().quote;
    const sent = (await send('POST', b, `/quotes/${quote.id}/send`, {})).json<SendQuoteResponse>();
    expect(sent).toMatchObject({ delivery: 'blocked', blockedReason: 'no_consent' });
    expect(sent.quote.status).toBe('sent');
    await t.runJobs(1);
    expect(t.sender.sent).toHaveLength(0);
    const quoteTexts = (await messagesOf(b.tenantId)).filter((m) => m.purpose === 'quote');
    expect(quoteTexts.map((m) => [m.status, m.blocked_reason])).toEqual([
      ['blocked', 'no_consent'],
    ]);

    const noNumber = await business();
    const other = (await draft(noNumber)).json<QuoteDetail>().quote;
    expect(
      (await send('POST', noNumber, `/quotes/${other.id}/send`, {})).json<SendQuoteResponse>(),
    ).toMatchObject({ delivery: 'no_channel', blockedReason: null });
  });

  it('is closed to other businesses and to roles without access', async () => {
    const b = await business();
    const other = await business();
    const quote = (await draft(b)).json<QuoteDetail>().quote;
    const before = await get(b, `/quotes/${quote.id}`);
    for (const [method, path, body] of [
      ['GET', `/quotes/${quote.id}`, undefined],
      ['PUT', `/quotes/${quote.id}`, { lines: LINES }],
      ['POST', `/quotes/${quote.id}/request-approval`, {}],
      ['POST', `/quotes/${quote.id}/approve`, {}],
      ['POST', `/quotes/${quote.id}/send`, {}],
    ] as const) {
      const response =
        method === 'GET' ? await get(other, path) : await send(method, other, path, body);
      expect(response.statusCode, path).toBe(404);
      const crossed =
        method === 'GET' ? await get(b, path, other) : await send(method, b, path, body, other);
      expect(crossed.statusCode, path).toBe(404);
    }
    expect((await get(other, '/quotes')).json<{ items: Quote[] }>().items).toHaveLength(0);
    expect((await draft(other, { leadId: (await lead(b)).id })).statusCode).toBe(404);

    for (const role of ['analyst', 'technician'] as const) {
      const member = await addMember(t, b, role);
      expect((await get(b, '/quotes', member)).statusCode).toBe(403);
      expect((await get(b, `/quotes/${quote.id}`, member)).statusCode).toBe(403);
      expect((await draft(b, {}, member)).statusCode).toBe(403);
      expect((await send('POST', b, `/quotes/${quote.id}/send`, {}, member)).statusCode).toBe(403);
    }
    expect((await call(t, 'GET', `${api(b)}/quotes`)).statusCode).toBe(401);
    expect((await get(b, `/quotes/${quote.id}`)).body).toBe(before.body);
  });
});

describe('the customer’s page', () => {
  async function sentQuote(b: Business, overrides: Record<string, unknown> = {}) {
    const customer = await lead(b, overrides);
    const quote = (await draft(b, { leadId: customer.id })).json<QuoteDetail>().quote;
    const sent = (await send('POST', b, `/quotes/${quote.id}/send`, {})).json<SendQuoteResponse>();
    return { id: quote.id, leadId: customer.id, token: tokenOf(sent.link) };
  }

  it('shows the quote to whoever holds the link, and to nobody else', async () => {
    const b = await business();
    const other = await business();
    const { token } = await sentQuote(b);
    const shown = await page(b.slug, token);
    expect(shown.statusCode).toBe(200);
    expect(shown.json<PublicQuote>()).toMatchObject({
      businessName: b.name,
      number: 1,
      status: 'sent',
      customerName: 'Casey Customer',
      currency: 'USD',
      subtotalCents: 9998,
      totalCents: 9998,
      validUntil: later(30).toISOString(),
    });
    // Nothing internal is shown.
    expect(Object.keys(shown.json<object>()).sort()).toEqual([
      'businessName',
      'currency',
      'customerName',
      'lines',
      'notes',
      'number',
      'status',
      'subtotalCents',
      'taxCents',
      'totalCents',
      'validUntil',
    ]);

    const wrong = `${token.slice(0, -4)}${token.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;
    expect((await page(b.slug, wrong)).statusCode).toBe(404);
    expect((await page(other.slug, token)).statusCode).toBe(404);
    expect((await page('no-such-business', token)).statusCode).toBe(404);
    expect((await page(b.slug, 'short')).statusCode).toBe(400);
    expect((await call(t, 'GET', `/api/v1/public/b/${b.slug}/quote`)).statusCode).toBe(400);
    expect((await decide(other.slug, token, { decision: 'accept' })).statusCode).toBe(404);
  });

  it('does not show a draft, even to someone who guesses its link', async () => {
    const b = await business();
    const quote = (await draft(b)).json<QuoteDetail>().quote;
    const row = await withAdmin(async (admin) => {
      const result = await admin.query('select token_hash from quotes where id = $1', [quote.id]);
      return result.rows[0] as { token_hash: string | null };
    });
    expect(row.token_hash).toBeNull();
  });

  it('accepts once, wins the lead, and cannot be changed afterwards', async () => {
    const b = await business();
    const { id, leadId, token } = await sentQuote(b);
    const accepted = await decide(b.slug, token, { decision: 'accept' });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json<PublicQuote>().status).toBe('accepted');
    expect(await quoteOf(b, id)).toMatchObject({
      status: 'accepted',
      decidedAt: START.toISOString(),
    });
    const detail = (await get(b, `/leads/${leadId}`)).json<{
      lead: { status: string };
      timeline: Array<{ type: string; actorName: string | null }>;
    }>();
    expect(detail.lead.status).toBe('won');
    expect(detail.timeline.find((event) => event.type === 'quote_accepted')?.actorName).toBeNull();

    // The same answer again changes nothing. A different one is refused.
    expect((await decide(b.slug, token, { decision: 'accept' })).statusCode).toBe(200);
    expect((await decide(b.slug, token, { decision: 'reject' })).statusCode).toBe(409);
    expect((await page(b.slug, token)).json<PublicQuote>().status).toBe('accepted');
    expect((await send('PUT', b, `/quotes/${id}`, { lines: LINES })).statusCode).toBe(422);
    expect((await send('POST', b, `/quotes/${id}/send`, {})).statusCode).toBe(422);
    expect(
      (await auditActions({ tenantId: b.tenantId })).filter((a) => a === 'quote.accepted'),
    ).toHaveLength(1);
  });

  it('records a decline with the customer’s reason and leaves the lead open', async () => {
    const b = await business();
    const { id, leadId, token } = await sentQuote(b);
    const declined = await decide(b.slug, token, { decision: 'reject', reason: ' Too expensive ' });
    expect(declined.json<PublicQuote>().status).toBe('rejected');
    expect(await quoteOf(b, id)).toMatchObject({
      status: 'rejected',
      declineReason: 'Too expensive',
    });
    expect(
      (await get(b, `/leads/${leadId}`)).json<{ lead: { status: string } }>().lead.status,
    ).toBe('new');
    expect((await decide(b.slug, token, { decision: 'accept' })).statusCode).toBe(409);
    expect((await decide(b.slug, token, { decision: 'maybe' })).statusCode).toBe(400);
  });

  it('runs out on its date', async () => {
    const b = await business();
    await saveRules(b, { quoteValidDays: 5 });
    const { id, token } = await sentQuote(b);
    // Five days, not seven: the staff session used below lapses after seven idle days.
    fixedNow = later(5);
    expect((await page(b.slug, token)).json<PublicQuote>().status).toBe('expired');
    const late = await decide(b.slug, token, { decision: 'accept' });
    expect(late.statusCode).toBe(422);
    expect(await quoteOf(b, id)).toMatchObject({ status: 'expired', decidedAt: null });
    expect((await get(b, '/quotes?status=expired')).json<{ items: Quote[] }>().items).toHaveLength(
      1,
    );
    expect((await get(b, '/quotes?status=sent')).json<{ items: Quote[] }>().items).toHaveLength(0);

    // Sending again gives it a new date and a new link; the old link is dead.
    const again = (await send('POST', b, `/quotes/${id}/send`, {})).json<SendQuoteResponse>();
    expect((await page(b.slug, token)).statusCode).toBe(404);
    expect((await page(b.slug, tokenOf(again.link))).json<PublicQuote>().status).toBe('sent');
  });

  it('withdraws the link when the quote is changed', async () => {
    const b = await business();
    const { id, token } = await sentQuote(b);
    expect((await send('PUT', b, `/quotes/${id}`, { lines: LINES })).statusCode).toBe(200);
    expect(await quoteOf(b, id)).toMatchObject({ status: 'draft', sentAt: null, version: 2 });
    expect((await page(b.slug, token)).statusCode).toBe(404);
    expect((await decide(b.slug, token, { decision: 'accept' })).statusCode).toBe(404);
  });

  it('reminds once of a quote still waiting, and not of one answered, changed or re-sent', async () => {
    const b = await business({ withNumber: true });
    const phone = newPhone();
    const waiting = await sentQuote(b, { phone });
    const answeredPhone = newPhone();
    const answered = await sentQuote(b, { phone: answeredPhone });
    await decide(b.slug, answered.token, { decision: 'accept' });

    fixedNow = later(3);
    const outcomes = await t.runJobs();
    // Two first texts, then one reminder sent and one skipped.
    expect(outcomes.filter((outcome) => outcome === 'skipped')).toHaveLength(1);
    expect(t.sender.to(phone).map((message) => message.body)).toEqual([
      expect.stringContaining('your quote is ready'),
      `${b.name}: a reminder that your quote is waiting. Use the link we sent you, or reply here with any questions.`,
    ]);
    expect(t.sender.to(answeredPhone)).toHaveLength(1);

    // The same reminder delivered again by the queue sends nothing more.
    const job = {
      name: 'quote.follow-up',
      data: { tenantId: b.tenantId, quoteId: waiting.id, sentAt: START.toISOString() },
    };
    t.pendingJobs.push(job);
    await t.runJobs();
    expect(t.sender.to(phone)).toHaveLength(2);

    // Sent again later: the reminder planned for the first sending no longer applies.
    fixedNow = later(4);
    await send('POST', b, `/quotes/${waiting.id}/send`, {});
    t.pendingJobs.length = 0;
    t.pendingJobs.push(job);
    expect(await t.runJobs()).toEqual(['skipped']);
  });
});
