import { newId } from '@quotering/db';
import { withAdmin } from '@quotering/db/testing';
import type { QuoteDetail, ReportSummary, SendQuoteResponse } from '@quotering/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, signUp, type Actor, type TestApp } from './helpers';
import { auditActions, setBusinessForTest } from './support';

let t: TestApp;
// 10:00 on Monday 8 March 2027 in New York.
const START = new Date('2027-03-08T15:00:00Z');
let fixedNow = START;
const HOUR = 60 * 60 * 1000;
const MARCH_8 = 'from=2027-03-08&to=2027-03-08';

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
const newPhone = () => `+1212${String(8000000 + (counter += 1)).padStart(7, '0')}`;
const newKey = () => `quote_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

const api = (actor: Actor) => `/api/v1/t/${actor.tenantId}`;
const get = (owner: Actor, path: string, as: Actor = owner) =>
  call(t, 'GET', `${api(owner)}${path}`, { cookie: as.cookie });
const send = (method: 'POST' | 'PUT' | 'PATCH', owner: Actor, path: string, body?: unknown) =>
  call(t, method, `${api(owner)}${path}`, { cookie: owner.cookie, body });
const summaryOf = async (b: Actor, query = MARCH_8) => {
  const response = await get(b, `/reports/summary?${query}`);
  expect(response.statusCode).toBe(200);
  return response.json<ReportSummary>();
};

interface Business extends Actor {
  slug: string;
}

/** A live business in New York with one phone number. */
async function business(): Promise<Business> {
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

/** Writes a quote for a new lead and sends it. Returns the quote and the customer's token. */
async function sentQuote(b: Business, unitAmountCents: number) {
  const created = await send('POST', b, '/quotes', {
    leadId: (await lead(b)).id,
    lines: [{ description: 'Work', quantity: 1, unitAmountCents }],
    idempotencyKey: newKey(),
  });
  expect(created.statusCode).toBe(201);
  const quote = created.json<QuoteDetail>().quote;
  const sent = await send('POST', b, `/quotes/${quote.id}/send`, {});
  expect(sent.statusCode).toBe(200);
  return { quote, token: sent.json<SendQuoteResponse>().link.split('/').at(-1) ?? '' };
}

/** A call as the telephony webhooks would have stored it. */
async function storeCall(
  b: Actor,
  values: { status: 'missed' | 'answered'; leadId?: string; isTest?: boolean },
) {
  await withAdmin(async (admin) => {
    let number = await admin.query('select id, number from phone_numbers where tenant_id = $1', [
      b.tenantId,
    ]);
    if (number.rowCount === 0) {
      await admin.query(
        "insert into phone_numbers (id, tenant_id, number, label) values ($1, $2, $3, 'Main')",
        [newId(), b.tenantId, newPhone()],
      );
      number = await admin.query('select id, number from phone_numbers where tenant_id = $1', [
        b.tenantId,
      ]);
    }
    const line = number.rows[0] as { id: string; number: string };
    await admin.query(
      `insert into calls (id, tenant_id, phone_number_id, provider, provider_call_id, from_number,
                          to_number, status, lead_id, is_test, started_at)
       values ($1, $2, $3, 'twilio', $4, $5, $6, $7, $8, $9, $10)`,
      [
        newId(),
        b.tenantId,
        line.id,
        `CA${newId()}`,
        newPhone(),
        line.number,
        values.status,
        values.leadId ?? null,
        values.isTest ?? false,
        fixedNow,
      ],
    );
  });
}

describe('the summary', () => {
  it('reports nothing as nothing: no rates, and no figure dressed up as zero income', async () => {
    const b = await business();
    const summary = await summaryOf(b);
    expect(summary).toMatchObject({
      period: { from: '2027-03-08', to: '2027-03-08', timeZone: 'America/New_York' },
      currency: 'USD',
      hasData: false,
      sources: [],
      lostReasons: [],
      technicians: [],
    });
    expect(summary.missedCalls.recoveryRate).toBeNull();
    expect(summary.qualification.rate).toBeNull();
    expect(summary.booking.rate).toBeNull();
    expect(summary.quotes.acceptanceRate).toBeNull();
    expect(summary.responseTime.medianSeconds).toBeNull();
    expect(summary.visits.noShowRate).toBeNull();
    expect(summary.assistant.appliedRate).toBeNull();
    expect(summary.money.paid).toEqual({ cents: null, count: 0 });
  });

  it('counts calls, leads and quotes, and keeps the money figures apart', async () => {
    const b = await business();
    const caller = await lead(b);
    await storeCall(b, { status: 'missed', leadId: caller.id });
    await storeCall(b, { status: 'answered' });
    const lost = await lead(b, { source: 'referral' });
    expect(
      (await send('PATCH', b, `/leads/${lost.id}`, { status: 'lost', lostReason: 'Too far away' }))
        .statusCode,
    ).toBe(200);

    const waiting = await sentQuote(b, 30_000);
    const accepted = await sentQuote(b, 70_000);
    const decision = await call(t, 'POST', `/api/v1/public/b/${b.slug}/quote/decision`, {
      headers: { 'x-link-token': accepted.token },
      body: { decision: 'accept' },
    });
    expect(decision.statusCode).toBe(200);

    const summary = await summaryOf(b);
    expect(summary.hasData).toBe(true);
    expect(summary.missedCalls).toMatchObject({
      calls: 2,
      answered: 1,
      missed: 1,
      recovered: 0,
      recoveryRate: 0,
    });
    // Four leads: the caller, the lost one, and one behind each quote. Accepting wins its lead.
    expect(summary.qualification).toEqual({ leads: 4, count: 1, rate: 0.25 });
    expect(summary.booking).toEqual({ leads: 4, count: 0, rate: 0 });
    expect(summary.lostReasons).toEqual([{ reason: 'Too far away', count: 1 }]);
    expect(summary.sources).toEqual([
      { source: 'phone', leads: 3, booked: 0 },
      { source: 'referral', leads: 1, booked: 0 },
    ]);
    expect(summary.quotes).toEqual({
      sent: 2,
      accepted: 1,
      declined: 0,
      expired: 0,
      waiting: 1,
      acceptanceRate: 0.5,
    });
    expect(summary.money).toEqual({
      pipeline: { cents: 30_000, count: 1 },
      booked: { cents: 70_000, count: 1 },
      completed: { cents: 0, count: 0 },
      paid: { cents: null, count: 0 },
    });
    expect(waiting.quote.id).not.toBe(accepted.quote.id);
  });

  it('never carries a total of the money figures', async () => {
    const b = await business();
    await sentQuote(b, 30_000);
    const response = await get(b, `/reports/summary?${MARCH_8}`);
    const { money } = response.json<ReportSummary>();
    expect(Object.keys(money).sort()).toEqual(['booked', 'completed', 'paid', 'pipeline']);
    for (const figure of Object.values(money)) {
      expect(Object.keys(figure).sort()).toEqual(['cents', 'count']);
    }
    expect(response.body).not.toMatch(/total|revenue|sum/i);
  });

  it('leaves out what was recorded in test mode', async () => {
    const b = await business();
    const real = await lead(b);
    const test = await lead(b);
    await withAdmin((admin) =>
      admin.query('update leads set is_test = true where id = $1', [test.id]),
    );
    await storeCall(b, { status: 'missed', leadId: real.id });
    await storeCall(b, { status: 'missed', isTest: true });
    const summary = await summaryOf(b);
    expect(summary.qualification.leads).toBe(1);
    expect(summary.missedCalls.missed).toBe(1);
  });

  it('cuts days on the business’s own clock', async () => {
    const b = await business();
    await lead(b);
    // 22:30 on 8 March in New York is already 9 March in UTC.
    fixedNow = new Date(START.getTime() + 12.5 * HOUR);
    await lead(b);
    // 00:30 on 9 March in New York.
    fixedNow = new Date(START.getTime() + 14.5 * HOUR);
    await lead(b);

    expect((await summaryOf(b, MARCH_8)).qualification.leads).toBe(2);
    expect((await summaryOf(b, 'from=2027-03-09&to=2027-03-09')).qualification.leads).toBe(1);
    expect((await summaryOf(b, 'from=2027-03-07&to=2027-03-07')).hasData).toBe(false);
    expect((await summaryOf(b, 'from=2027-03-01&to=2027-03-31')).qualification.leads).toBe(3);
  });

  it('refuses a period that makes no sense', async () => {
    const b = await business();
    for (const query of [
      'from=2027-03-09&to=2027-03-08',
      'from=2027-02-30&to=2027-03-08',
      'from=2026-01-01&to=2027-03-08',
      'from=2027-03-08',
      '',
    ]) {
      expect((await get(b, `/reports/summary?${query}`)).statusCode).toBe(400);
    }
  });

  it('shows one business nothing of another', async () => {
    const mine = await business();
    const theirs = await business();
    await lead(theirs);
    await sentQuote(theirs, 50_000);
    expect((await summaryOf(mine)).hasData).toBe(false);
    for (const path of [
      `/reports/summary?${MARCH_8}`,
      `/reports/export?dataset=leads&${MARCH_8}`,
      `/reports/summary.pdf?${MARCH_8}`,
    ]) {
      expect((await get(theirs, path, mine)).statusCode).toBe(404);
      expect((await call(t, 'GET', `${api(theirs)}${path}`)).statusCode).toBe(401);
    }
  });

  it('is read by those who may read reports, and exported only by those who may export', async () => {
    const b = await business();
    const admin = await addMember(t, b, 'admin');
    const analyst = await addMember(t, b, 'analyst');
    const dispatcher = await addMember(t, b, 'dispatcher');
    const technician = await addMember(t, b, 'technician');
    const summary = `/reports/summary?${MARCH_8}`;
    const csv = `/reports/export?dataset=leads&${MARCH_8}`;
    const pdf = `/reports/summary.pdf?${MARCH_8}`;

    expect((await get(b, summary, admin)).statusCode).toBe(200);
    expect((await get(b, summary, analyst)).statusCode).toBe(200);
    expect((await get(b, summary, dispatcher)).statusCode).toBe(403);
    expect((await get(b, summary, technician)).statusCode).toBe(403);

    expect((await get(b, csv, admin)).statusCode).toBe(200);
    for (const member of [analyst, dispatcher, technician]) {
      expect((await get(b, csv, member)).statusCode).toBe(403);
      expect((await get(b, pdf, member)).statusCode).toBe(403);
    }
    // A refused export leaves no trace of an export.
    expect(
      (await auditActions({ tenantId: b.tenantId })).filter((a) => a === 'report.exported'),
    ).toHaveLength(1);
  });
});

describe('exports', () => {
  it('writes a CSV file that a spreadsheet will not run, and records who took it', async () => {
    const b = await business();
    const other = await business();
    await lead(b, { name: '=HYPERLINK("http://evil.example","Click")' });
    await lead(b, { name: 'Smith, Jo' });
    await lead(other, { name: 'Someone Else' });

    const response = await get(b, `/reports/export?dataset=leads&${MARCH_8}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename="leads-2027-03-08-to-2027-03-08.csv"',
    );
    expect(response.headers['cache-control']).toBe('no-store');
    const lines = response.body
      .replace(/^\uFEFF/, '')
      .trim()
      .split('\r\n');
    expect(lines[0]).toBe(
      'Created,Customer,Source,Status,Service,Postal code,Assigned to,Lost reason',
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('"\'=HYPERLINK(""http://evil.example"",""Click"")"');
    expect(lines[2]).toContain('"Smith, Jo"');
    expect(response.body).not.toContain('Someone Else');

    const events = await withAdmin(async (admin) => {
      const result = await admin.query(
        "select actor_user_id, metadata from audit_events where tenant_id = $1 and action = 'report.exported'",
        [b.tenantId],
      );
      return result.rows as Array<{ actor_user_id: string; metadata: Record<string, unknown> }>;
    });
    expect(events).toEqual([
      {
        actor_user_id: b.userId,
        metadata: {
          dataset: 'leads',
          format: 'csv',
          from: '2027-03-08',
          to: '2027-03-08',
          rows: 2,
        },
      },
    ]);
  });

  it('exports calls, quotes and visits with their own columns', async () => {
    const b = await business();
    await storeCall(b, { status: 'missed' });
    await sentQuote(b, 12_345);
    const rowsOf = async (dataset: string) =>
      (await get(b, `/reports/export?dataset=${dataset}&${MARCH_8}`)).body
        .replace(/^\uFEFF/, '')
        .trim()
        .split('\r\n');

    const calls = await rowsOf('calls');
    expect(calls[0]).toBe('Started,Customer,Outcome,Outside opening hours,Seconds,Text reply sent');
    expect(calls[1]).toBe('2027-03-08T15:00:00.000Z,,missed,,,no');

    const quotes = await rowsOf('quotes');
    expect(quotes).toHaveLength(2);
    expect(quotes[1]).toMatch(/^1,Casey Customer,sent,123\.45,USD,2027-03-08T15:00:00\.000Z,/);

    const visits = await rowsOf('visits');
    expect(visits).toEqual([
      'Starts,Ends,Customer,Technician,Service,Status,Emergency,Reason for cancelling',
    ]);
  });

  it('refuses a list it does not know and a bad period', async () => {
    const b = await business();
    expect((await get(b, `/reports/export?dataset=users&${MARCH_8}`)).statusCode).toBe(400);
    expect((await get(b, `/reports/export?${MARCH_8}`)).statusCode).toBe(400);
    expect(
      (await get(b, '/reports/export?dataset=leads&from=2027-03-09&to=2027-03-08')).statusCode,
    ).toBe(400);
    expect(await auditActions({ tenantId: b.tenantId })).not.toContain('report.exported');
  });

  it('hands the summary over as a PDF', async () => {
    const b = await business();
    await sentQuote(b, 30_000);
    const response = await get(b, `/reports/summary.pdf?${MARCH_8}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/pdf');
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename="summary-2027-03-08-to-2027-03-08.pdf"',
    );
    expect(response.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(response.rawPayload.toString('latin1')).toContain('Waiting for an answer: 300.00 USD');
    expect(await auditActions({ tenantId: b.tenantId })).toContain('report.exported');
  });
});
