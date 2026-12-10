import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addMember,
  call,
  createTestApp,
  signUp,
  uniqueEmail,
  type Actor,
  type TestApp,
} from './helpers';
import { auditActions, countRows, setTenantStatusForTest } from './support';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp();
});
afterAll(async () => {
  await t.close();
});

interface Business extends Actor {
  slug: string;
}

let keyCounter = 0;
const requestKey = () =>
  `req_${Date.now().toString(36)}_${(keyCounter += 1)}_${Math.random().toString(36).slice(2, 12)}`;
let phoneCounter = Math.floor(Math.random() * 800000);
/** A different valid US number each time. */
const newPhone = () => `+1415${String(2000000 + (phoneCounter += 1)).padStart(7, '0')}`;

async function business(name?: string): Promise<Business> {
  const owner = await signUp(t, name ? { businessName: name } : {});
  const details = await call(t, 'GET', `/api/v1/t/${owner.tenantId}`, { cookie: owner.cookie });
  return { ...owner, slug: details.json<{ slug: string }>().slug };
}

const api = (actor: Actor) => `/api/v1/t/${actor.tenantId}`;
const get = (owner: Actor, path: string, as: Actor = owner) =>
  call(t, 'GET', `${api(owner)}${path}`, { cookie: as.cookie });
const send = (
  method: 'POST' | 'PUT' | 'PATCH',
  owner: Actor,
  path: string,
  body?: unknown,
  as: Actor = owner,
) => call(t, method, `${api(owner)}${path}`, { cookie: as.cookie, body });

const form = (overrides: Record<string, unknown> = {}) => ({
  name: 'Jordan Customer',
  phone: newPhone(),
  email: uniqueEmail('customer'),
  message: 'My kitchen tap is leaking.',
  consent: true,
  idempotencyKey: requestKey(),
  elapsedMs: 9000,
  ...overrides,
});
const submit = (b: Business, body: Record<string, unknown>) =>
  call(t, 'POST', `/api/v1/public/b/${b.slug}/requests`, { body });

interface LeadItem {
  id: string;
  contactId: string;
  contactName: string;
  status: string;
  source: string;
}
const leadsOf = async (b: Actor, query = '') =>
  (await get(b, `/leads${query}`)).json<{ items: LeadItem[]; nextCursor: string | null }>();

describe('public request form', () => {
  it('describes the business and its services without signing in', async () => {
    const b = await business('Form Test Plumbing');
    await send('POST', b, '/services', { name: 'Leak repair' });
    const hidden = (await send('POST', b, '/services', { name: 'Old service' })).json<{
      id: string;
    }>();
    await send('PATCH', b, `/services/${hidden.id}`, { active: false });

    const response = await call(t, 'GET', `/api/v1/public/b/${b.slug}/request-form`);
    expect(response.statusCode).toBe(200);
    const body = response.json<{
      businessName: string;
      services: unknown[];
      consentText: string;
    }>();
    expect(body.businessName).toBe('Form Test Plumbing');
    expect(body.services).toEqual([{ key: 'leak-repair', name: 'Leak repair' }]);
    expect(body.consentText).toContain('Form Test Plumbing');
    // Nothing internal: no ids, no prices, no settings.
    expect(response.body).not.toMatch(/tenantId|"id"|amountCents|mode/);
  });

  it('answers 404 for a slug that does not exist, is malformed, or belongs to a suspended business', async () => {
    for (const slug of ['no-such-business-here', 'UPPER', 'a', "x'; drop table leads;--"]) {
      const response = await call(
        t,
        'GET',
        `/api/v1/public/b/${encodeURIComponent(slug)}/request-form`,
      );
      expect([400, 404], slug).toContain(response.statusCode);
    }
    const b = await business();
    await setTenantStatusForTest(b.tenantId, 'suspended');
    try {
      expect((await call(t, 'GET', `/api/v1/public/b/${b.slug}/request-form`)).statusCode).toBe(
        404,
      );
      expect((await submit(b, form())).statusCode).toBe(404);
      expect(await countRows('leads', b.tenantId)).toBe(0);
    } finally {
      await setTenantStatusForTest(b.tenantId, 'active');
    }
  });

  it('creates a contact, a lead, a timeline entry and the consent record together', async () => {
    const b = await business('Consent Test Plumbing');
    await send('POST', b, '/services', { name: 'Leak repair' });
    const phone = newPhone();
    const email = uniqueEmail('casey');
    const response = await submit(
      b,
      form({
        name: '  Casey   Customer ',
        phone: phone.replace('+1415', '+1 (415) '),
        email: email.toUpperCase(),
        serviceKey: 'leak-repair',
        postalCode: '94107',
        marketingConsent: true,
        utm: { source: 'google', medium: 'cpc', campaign: 'spring', junk: 'ignored' },
        referrer: 'https://www.google.com/',
        landingPage: 'https://acme.example/leaks?utm_source=google',
      }),
    );
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ received: true });

    const { items } = await leadsOf(b);
    expect(items).toHaveLength(1);
    const detail = (await get(b, `/leads/${items[0]?.id}`)).json<{
      lead: Record<string, unknown>;
      contact: {
        name: string;
        phones: string[];
        emails: string[];
        consents: Array<Record<string, unknown>>;
      };
      timeline: Array<{ type: string; actorName: string | null }>;
    }>();
    expect(detail.lead).toMatchObject({
      status: 'new',
      source: 'web_form',
      serviceName: 'Leak repair',
      message: 'My kitchen tap is leaking.',
      postalCode: '94107',
      isTest: true,
      utm: { source: 'google', medium: 'cpc', campaign: 'spring', term: null, content: null },
      referrer: 'https://www.google.com/',
      assignedMembershipId: null,
    });
    expect(detail.contact).toMatchObject({
      name: 'Casey Customer',
      phones: [phone],
      emails: [email],
    });
    expect(
      detail.contact.consents
        .map((c) => `${String(c.purpose)}:${String(c.granted)}:${String(c.source)}`)
        .sort(),
    ).toEqual(['contact:true:web_form', 'marketing:true:web_form']);
    expect(detail.timeline.map((e) => e.type)).toEqual(['lead_created']);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('lead.received');
  });

  it('stores the exact consent wording the customer saw', async () => {
    const b = await business('Wording Test Roofing');
    await submit(b, form());
    const { withAdmin } = await import('@quotering/db/testing');
    const wording = await withAdmin(async (admin) => {
      const result = await admin.query(
        "select wording from consent_records where tenant_id = $1 and purpose = 'contact'",
        [b.tenantId],
      );
      return (result.rows[0] as { wording: string }).wording;
    });
    const shown = (await call(t, 'GET', `/api/v1/public/b/${b.slug}/request-form`)).json<{
      consentText: string;
    }>().consentText;
    expect(wording).toBe(shown);
  });

  it('creates one lead when the same form is sent twice, or twice at once', async () => {
    const b = await business();
    const body = form();
    expect((await submit(b, body)).statusCode).toBe(202);
    expect((await submit(b, body)).statusCode).toBe(202);
    expect(await countRows('leads', b.tenantId)).toBe(1);

    const racing = form();
    const results = await Promise.all([submit(b, racing), submit(b, racing), submit(b, racing)]);
    expect(results.map((r) => r.statusCode)).toEqual([202, 202, 202]);
    expect(await countRows('leads', b.tenantId)).toBe(2);
    expect(await countRows('contacts', b.tenantId)).toBe(2);
    expect(await countRows('timeline_events', b.tenantId)).toBe(2);
  });

  it("does not let one business reuse another business's request key", async () => {
    const a = await business();
    const b = await business();
    const body = form();
    await submit(a, body);
    await submit(b, body);
    expect(await countRows('leads', a.tenantId)).toBe(1);
    expect(await countRows('leads', b.tenantId)).toBe(1);
  });

  it.each([
    ['a filled honeypot', { companyWebsite: 'https://spam.example' }],
    ['a form sent faster than a person can type', { elapsedMs: 300 }],
  ])('accepts %s silently and stores nothing', async (_label, fields) => {
    const b = await business();
    const response = await submit(b, form(fields));
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ received: true });
    for (const table of ['leads', 'contacts', 'timeline_events', 'consent_records']) {
      expect(await countRows(table, b.tenantId), table).toBe(0);
    }
    expect(await auditActions({ tenantId: b.tenantId })).not.toContain('lead.received');
  });

  it.each([
    ['no way to reply', { phone: '', email: '' }, 'body/phone'],
    ['consent not given', { consent: false }, 'body/consent'],
    ['an invalid phone number', { phone: '12345' }, 'body/phone'],
    ['an invalid email', { email: 'not-an-email' }, 'body/email'],
    ['no name', { name: '   ' }, 'body/name'],
    ['a malformed request key', { idempotencyKey: 'short' }, 'body/idempotencyKey'],
    ['a message that is far too long', { message: 'x'.repeat(2001) }, 'body/message'],
  ])('rejects a request with %s and stores nothing', async (_label, fields, path) => {
    const b = await business();
    const response = await submit(b, form(fields));
    expect(response.statusCode).toBe(400);
    expect(
      response.json<{ error: { details: Array<{ path: string }> } }>().error.details[0]?.path,
    ).toBe(path);
    expect(await countRows('leads', b.tenantId)).toBe(0);
    expect(await countRows('contacts', b.tenantId)).toBe(0);
  });

  it('accepts a request with only an email, and keeps hostile text as plain text', async () => {
    const b = await business();
    const message = `<script>alert(1)</script> '; drop table leads; -- {{7*7}}`;
    const response = await submit(
      b,
      form({ phone: '', name: '<b>Robert</b>', message, serviceKey: 'no-such-service' }),
    );
    expect(response.statusCode).toBe(202);
    const { items } = await leadsOf(b);
    const detail = (await get(b, `/leads/${items[0]?.id}`)).json<{
      lead: { message: string; serviceId: string | null };
      contact: { name: string; phones: string[] };
    }>();
    expect(detail.lead.message).toBe(message);
    expect(detail.lead.serviceId).toBeNull();
    expect(detail.contact).toMatchObject({ name: '<b>Robert</b>', phones: [] });
  });

  it('ignores a tenant id supplied by the sender', async () => {
    const a = await business();
    const b = await business();
    await submit(
      a,
      form({ tenantId: b.tenantId, tenant_id: b.tenantId, isTest: false, status: 'won' }),
    );
    expect(await countRows('leads', a.tenantId)).toBe(1);
    expect(await countRows('leads', b.tenantId)).toBe(0);
    expect((await leadsOf(a)).items[0]).toMatchObject({ status: 'new' });
  });

  it('needs the CSRF header and refuses an oversized body', async () => {
    const b = await business();
    const bare = await t.app.inject({
      method: 'POST',
      url: `/api/v1/public/b/${b.slug}/requests`,
      payload: form(),
    });
    expect(bare.statusCode).toBe(403);
    const huge = await submit(b, form({ referrer: 'x'.repeat(20000) }));
    expect(huge.statusCode).toBe(413);
    expect(await countRows('leads', b.tenantId)).toBe(0);
  });

  it('limits how many requests one address may send', async () => {
    const limited = await createTestApp({ env: { PUBLIC_FORM_RATE_LIMIT_PER_10_MIN: '3' } });
    try {
      const owner = await signUp(limited);
      const slug = (
        await call(limited, 'GET', `/api/v1/t/${owner.tenantId}`, { cookie: owner.cookie })
      ).json<{ slug: string }>().slug;
      const codes: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        const response = await call(limited, 'POST', `/api/v1/public/b/${slug}/requests`, {
          body: form(),
        });
        codes.push(response.statusCode);
      }
      expect(codes).toEqual([202, 202, 202, 429, 429]);
      expect(await countRows('leads', owner.tenantId)).toBe(3);
    } finally {
      await limited.close();
    }
  });

  it('marks a referral and records who referred the customer', async () => {
    const b = await business();
    await submit(b, form({ referredBy: 'Sam Neighbour' }));
    const { items } = await leadsOf(b, '?source=referral');
    expect(items).toHaveLength(1);
    const detail = (await get(b, `/leads/${items[0]?.id}`)).json<{
      lead: { referredBy: string };
    }>();
    expect(detail.lead.referredBy).toBe('Sam Neighbour');
  });

  it('records whether the postal code is inside the service area', async () => {
    const b = await business();
    await send('PUT', b, '/profile', {
      legalName: null,
      phone: null,
      email: null,
      website: null,
      industry: 'plumbing',
      country: 'US',
      timeZone: 'America/New_York',
      currency: 'USD',
    });
    await send('PUT', b, '/service-areas', { areas: [{ kind: 'postal_prefix', value: '941' }] });
    await submit(b, form({ name: 'Inside Area', postalCode: '94107' }));
    await submit(b, form({ name: 'Outside Area', postalCode: '10001' }));
    await submit(b, form({ name: 'Unknown Area' }));
    const { items } = await leadsOf(b);
    const area = new Map<string, unknown>();
    for (const item of items) {
      const detail = (await get(b, `/leads/${item.id}`)).json<{
        lead: { inServiceArea: boolean | null };
      }>();
      area.set(item.contactName, detail.lead.inServiceArea);
    }
    expect(Object.fromEntries(area)).toEqual({
      'Inside Area': true,
      'Outside Area': false,
      'Unknown Area': null,
    });
  });
});

describe('matching a request to a contact', () => {
  it('attaches a second request from the same phone number to the existing contact', async () => {
    const b = await business();
    const phone = newPhone();
    await submit(b, form({ name: 'Pat Example', phone, email: '' }));
    // Typed differently, with a different name and a new email: still the same phone.
    const email = uniqueEmail('pat');
    await submit(
      b,
      form({ name: 'Patricia Example', phone: phone.replace('+1415', '+1 415-'), email }),
    );

    expect(await countRows('contacts', b.tenantId)).toBe(1);
    const { items } = await leadsOf(b);
    expect(items).toHaveLength(2);
    expect(new Set(items.map((item) => item.contactId)).size).toBe(1);

    const detail = (await get(b, `/leads/${items[0]?.id}`)).json<{
      contact: { name: string; phones: string[]; emails: string[] };
      timeline: unknown[];
      otherLeads: unknown[];
    }>();
    // The first name is kept; the new email is added.
    expect(detail.contact).toMatchObject({ name: 'Pat Example', phones: [phone], emails: [email] });
    expect(detail.timeline).toHaveLength(2);
    expect(detail.otherLeads).toHaveLength(1);
    expect((await get(b, '/duplicates')).json<{ items: unknown[] }>().items).toEqual([]);
  });

  it('creates one contact when two requests with the same new phone arrive together', async () => {
    const b = await business();
    const phone = newPhone();
    const results = await Promise.all(
      [1, 2, 3, 4].map((n) => submit(b, form({ name: `Racer ${n}`, phone, email: '' }))),
    );
    expect(results.every((r) => r.statusCode === 202)).toBe(true);
    expect(await countRows('leads', b.tenantId)).toBe(4);
    expect(await countRows('contacts', b.tenantId)).toBe(1);
  });

  it('attaches by email when nothing contradicts it', async () => {
    const b = await business();
    const email = uniqueEmail('emailonly');
    await submit(b, form({ phone: '', email }));
    const phone = newPhone();
    await submit(b, form({ phone, email }));
    expect(await countRows('contacts', b.tenantId)).toBe(1);
    const { items } = await leadsOf(b);
    const detail = (await get(b, `/leads/${items[0]?.id}`)).json<{
      contact: { phones: string[] };
    }>();
    expect(detail.contact.phones).toEqual([phone]);
  });

  it('keeps a same-email, different-phone request apart and puts the pair up for review', async () => {
    const b = await business();
    const email = uniqueEmail('shared');
    await submit(b, form({ name: 'Alex Parent', email }));
    await submit(b, form({ name: 'Riley Child', email }));

    expect(await countRows('contacts', b.tenantId)).toBe(2);
    const duplicates = (await get(b, '/duplicates')).json<{
      items: Array<{ reason: string; contacts: Array<{ name: string; leadCount: number }> }>;
    }>().items;
    expect(duplicates).toHaveLength(1);
    expect(duplicates[0]?.reason).toBe('same_email_different_phone');
    expect(duplicates[0]?.contacts.map((c) => c.name).sort()).toEqual([
      'Alex Parent',
      'Riley Child',
    ]);
    expect(duplicates[0]?.contacts.map((c) => c.leadCount)).toEqual([1, 1]);
  });

  it('raises a pair when the phone and the email belong to different contacts', async () => {
    const b = await business();
    const phone = newPhone();
    const email = uniqueEmail('other');
    await submit(b, form({ name: 'Phone Owner', phone, email: '' }));
    await submit(b, form({ name: 'Email Owner', phone: '', email }));
    await submit(b, form({ name: 'Both', phone, email }));

    expect(await countRows('contacts', b.tenantId)).toBe(2);
    const { items } = await leadsOf(b);
    const both = items.find((item) => item.contactName === 'Phone Owner');
    expect(items.filter((item) => item.contactId === both?.contactId)).toHaveLength(2);
    const duplicates = (await get(b, '/duplicates')).json<{ items: Array<{ reason: string }> }>()
      .items;
    expect(duplicates.map((d) => d.reason)).toEqual(['phone_and_email_disagree']);
  });

  it('raises a pair for the same name and postal code, compared without case or spacing', async () => {
    const b = await business();
    await submit(b, form({ name: 'José  Álvarez', postalCode: 'sw1a 1aa' }));
    await submit(b, form({ name: 'jose alvarez', postalCode: 'SW1A1AA' }));
    await submit(b, form({ name: 'Jose Alvarez', postalCode: '99999' }));
    expect(await countRows('contacts', b.tenantId)).toBe(3);
    const duplicates = (await get(b, '/duplicates')).json<{ items: Array<{ reason: string }> }>()
      .items;
    expect(duplicates.map((d) => d.reason)).toEqual(['same_name_and_postal_code']);
  });

  it('never matches a contact of another business', async () => {
    const a = await business();
    const b = await business();
    const phone = newPhone();
    const email = uniqueEmail('cross');
    await submit(a, form({ name: 'Shared Person', phone, email, postalCode: '94107' }));
    await submit(b, form({ name: 'Shared Person', phone, email, postalCode: '94107' }));
    expect(await countRows('contacts', a.tenantId)).toBe(1);
    expect(await countRows('contacts', b.tenantId)).toBe(1);
    const [la, lb] = [(await leadsOf(a)).items[0], (await leadsOf(b)).items[0]];
    expect(la?.contactId).not.toBe(lb?.contactId);
    expect((await get(a, '/duplicates')).json<{ items: unknown[] }>().items).toEqual([]);
    expect((await get(b, '/duplicates')).json<{ items: unknown[] }>().items).toEqual([]);
  });
});

describe('reviewing possible duplicates', () => {
  async function pair(b: Business) {
    const email = uniqueEmail('dup');
    const phoneA = newPhone();
    const phoneB = newPhone();
    await submit(b, form({ name: 'First Entry', phone: phoneA, email, marketingConsent: true }));
    await submit(b, form({ name: 'Second Entry', phone: phoneB, email }));
    const duplicate = (await get(b, '/duplicates')).json<{
      items: Array<{ id: string; contacts: Array<{ id: string; name: string }> }>;
    }>().items[0];
    if (!duplicate) throw new Error('No duplicate was raised');
    const first = duplicate.contacts.find((c) => c.name === 'First Entry');
    const second = duplicate.contacts.find((c) => c.name === 'Second Entry');
    if (!first || !second) throw new Error('Pair is incomplete');
    return { duplicate, first, second, phoneA, phoneB, email };
  }

  it('merges into the chosen contact, keeping both histories, and audits it', async () => {
    const b = await business();
    const { duplicate, first, second, phoneA, phoneB, email } = await pair(b);
    const secondLead = (await leadsOf(b)).items.find((item) => item.contactId === second.id);
    await send('POST', b, `/leads/${secondLead?.id}/notes`, { text: 'Called back, no answer.' });

    const merged = await send('POST', b, `/duplicates/${duplicate.id}/merge`, {
      keepContactId: first.id,
    });
    expect(merged.statusCode).toBe(200);

    const { items } = await leadsOf(b);
    expect(items).toHaveLength(2);
    expect(
      items.every((item) => item.contactId === first.id && item.contactName === 'First Entry'),
    ).toBe(true);

    const detail = (await get(b, `/leads/${secondLead?.id}`)).json<{
      contact: {
        id: string;
        phones: string[];
        emails: string[];
        consents: Array<{ purpose: string }>;
      };
      timeline: Array<{ type: string; data: Record<string, unknown> }>;
      duplicates: unknown[];
    }>();
    expect(detail.contact.id).toBe(first.id);
    expect(detail.contact.phones.sort()).toEqual([phoneA, phoneB].sort());
    expect(detail.contact.emails).toEqual([email]);
    expect(detail.contact.consents.map((c) => c.purpose).sort()).toEqual(['contact', 'marketing']);
    expect(detail.timeline.map((e) => e.type).sort()).toEqual([
      'contacts_merged',
      'lead_created',
      'lead_created',
      'note_added',
    ]);
    expect(detail.timeline.find((e) => e.type === 'contacts_merged')?.data).toMatchObject({
      mergedName: 'Second Entry',
      leadsMoved: 1,
    });
    expect(detail.duplicates).toEqual([]);
    expect((await get(b, '/duplicates')).json<{ items: unknown[] }>().items).toEqual([]);

    const log = (await get(b, '/audit-events?limit=50')).json<{
      items: Array<{ action: string; metadata: Record<string, unknown> }>;
    }>();
    const entry = log.items.find((e) => e.action === 'contact.merged');
    expect(entry?.metadata).toMatchObject({ mergedContactId: second.id, leadsMoved: 1 });

    // A later request from the merged contact's phone joins the kept contact.
    await submit(b, form({ name: 'Second Entry', phone: phoneB, email: '' }));
    expect((await leadsOf(b)).items.every((item) => item.contactId === first.id)).toBe(true);
    // Nothing was deleted: the emptied contact is still there, marked as merged.
    expect(await countRows('contacts', b.tenantId)).toBe(2);
  });

  it('cannot be merged twice, or into a contact outside the pair', async () => {
    const b = await business();
    const { duplicate, first, second } = await pair(b);
    const outsider = (await leadsOf(b)).items[0];
    await submit(b, form({ name: 'Unrelated' }));
    const unrelated = (await leadsOf(b)).items.find((item) => item.contactName === 'Unrelated');
    expect(outsider).toBeDefined();

    const wrong = await send('POST', b, `/duplicates/${duplicate.id}/merge`, {
      keepContactId: unrelated?.contactId,
    });
    expect(wrong.statusCode).toBe(400);
    const both = await Promise.all([
      send('POST', b, `/duplicates/${duplicate.id}/merge`, { keepContactId: first.id }),
      send('POST', b, `/duplicates/${duplicate.id}/merge`, { keepContactId: second.id }),
    ]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await send('POST', b, `/duplicates/${duplicate.id}/dismiss`)).statusCode).toBe(409);
  });

  it('dismisses a pair for good: the same two contacts are not raised again', async () => {
    const b = await business();
    const { duplicate, phoneB, email } = await pair(b);
    expect((await send('POST', b, `/duplicates/${duplicate.id}/dismiss`)).statusCode).toBe(200);
    expect((await get(b, '/duplicates')).json<{ items: unknown[] }>().items).toEqual([]);
    await submit(b, form({ name: 'Second Entry', phone: phoneB, email }));
    expect((await get(b, '/duplicates')).json<{ items: unknown[] }>().items).toEqual([]);
    expect(await countRows('contacts', b.tenantId)).toBe(2);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('duplicate.dismissed');
  });
});

describe('working a lead', () => {
  it('adds a lead by hand and records who did it', async () => {
    const b = await business();
    const service = (await send('POST', b, '/services', { name: 'Drain cleaning' })).json<{
      id: string;
    }>();
    const phone = newPhone();
    const response = await send('POST', b, '/leads', {
      name: 'Morgan Caller',
      phone,
      source: 'phone',
      serviceId: service.id,
      message: 'Blocked drain in the basement.',
      consent: true,
    });
    expect(response.statusCode).toBe(201);
    const detail = response.json<{
      lead: Record<string, unknown>;
      contact: { phones: string[]; consents: Array<Record<string, unknown>> };
      timeline: Array<{ type: string; actorName: string | null }>;
    }>();
    expect(detail.lead).toMatchObject({
      source: 'phone',
      serviceName: 'Drain cleaning',
      status: 'new',
    });
    expect(detail.contact.phones).toEqual([phone]);
    expect(detail.contact.consents).toEqual([
      expect.objectContaining({ purpose: 'contact', granted: true, source: 'staff' }),
    ]);
    expect(detail.timeline[0]).toMatchObject({ type: 'lead_created', actorName: 'Olivia Owner' });
    expect(await auditActions({ tenantId: b.tenantId })).toContain('lead.created');
  });

  it.each([
    ['no phone or email', { name: 'Nobody', source: 'phone' }],
    ['a source staff cannot choose', { name: 'Web', phone: '+14155550111', source: 'web_form' }],
    [
      'a service that does not exist',
      {
        name: 'Ghost',
        phone: '+14155550112',
        source: 'phone',
        serviceId: '01930000-0000-7000-8000-0000000000ff',
      },
    ],
  ])('refuses a hand-made lead with %s', async (_label, body) => {
    const b = await business();
    const response = await send('POST', b, '/leads', body);
    expect([400, 404]).toContain(response.statusCode);
    expect(await countRows('leads', b.tenantId)).toBe(0);
    expect(await countRows('contacts', b.tenantId)).toBe(0);
  });

  it('changes status, with a reason only when lost, and records each change', async () => {
    const b = await business();
    await submit(b, form());
    const lead = (await leadsOf(b)).items[0];
    const path = `/leads/${lead?.id}`;

    expect((await send('PATCH', b, path, { status: 'contacted' })).json()).toMatchObject({
      status: 'contacted',
    });
    expect((await send('PATCH', b, path, { status: 'contacted' })).statusCode).toBe(200);
    expect(
      (await send('PATCH', b, path, { status: 'qualified', lostReason: 'Too far' })).statusCode,
    ).toBe(400);
    expect((await send('PATCH', b, path, { status: 'archived' })).statusCode).toBe(400);
    const lost = await send('PATCH', b, path, {
      status: 'lost',
      lostReason: 'Chose another company',
    });
    expect(lost.json()).toMatchObject({ status: 'lost', lostReason: 'Chose another company' });
    expect((await send('PATCH', b, path, { status: 'new' })).json()).toMatchObject({
      status: 'new',
      lostReason: null,
    });

    const detail = (await get(b, path)).json<{
      timeline: Array<{ type: string; data: Record<string, unknown> }>;
    }>();
    const changes = detail.timeline
      .filter((e) => e.type === 'status_changed')
      .map((e) => `${String(e.data.from)}>${String(e.data.to)}`);
    // Newest first. Repeating the same status added nothing.
    expect(changes).toEqual(['lost>new', 'contacted>lost', 'new>contacted']);
  });

  it('assigns a lead to someone who can work leads, and to nobody else', async () => {
    const b = await business();
    const dispatcher = await addMember(t, b, 'dispatcher');
    const technician = await addMember(t, b, 'technician');
    const other = await business();
    const outsider = await addMember(t, other, 'dispatcher');
    await submit(b, form());
    const lead = (await leadsOf(b)).items[0];
    const path = `/leads/${lead?.id}/assignee`;

    expect((await send('PUT', b, path, { membershipId: technician.membershipId })).statusCode).toBe(
      422,
    );
    expect((await send('PUT', b, path, { membershipId: outsider.membershipId })).statusCode).toBe(
      404,
    );
    const assigned = await send('PUT', b, path, { membershipId: dispatcher.membershipId });
    expect(assigned.json()).toMatchObject({
      assignedMembershipId: dispatcher.membershipId,
      assignedName: 'Test dispatcher',
    });

    expect((await leadsOf(dispatcher, '?assigned=me')).items).toHaveLength(1);
    expect((await leadsOf(b, '?assigned=me')).items).toHaveLength(0);
    expect((await leadsOf(b, '?assigned=unassigned')).items).toHaveLength(0);
    expect((await leadsOf(b, `?assigned=${dispatcher.membershipId}`)).items).toHaveLength(1);

    const cleared = await send('PUT', b, path, { membershipId: null });
    expect(cleared.json()).toMatchObject({ assignedMembershipId: null, assignedName: null });
    const counts = (await get(b, '/leads/counts')).json<{
      byStatus: Record<string, number>;
      unassignedOpen: number;
    }>();
    expect(counts).toMatchObject({ byStatus: { new: 1, won: 0 }, unassignedOpen: 1 });
  });

  it('adds notes to the timeline with their author', async () => {
    const b = await business();
    await submit(b, form());
    const lead = (await leadsOf(b)).items[0];
    const note = await send('POST', b, `/leads/${lead?.id}/notes`, {
      text: '  Prefers mornings.  ',
    });
    expect(note.statusCode).toBe(201);
    expect(note.json()).toMatchObject({
      type: 'note_added',
      actorName: 'Olivia Owner',
      data: { text: 'Prefers mornings.' },
    });
    expect((await send('POST', b, `/leads/${lead?.id}/notes`, { text: '   ' })).statusCode).toBe(
      400,
    );
    // Note text stays in the timeline and out of the audit log.
    expect((await get(b, '/audit-events?limit=50')).body).not.toContain('Prefers mornings');
  });
});

describe('lead list', () => {
  let b: Business;
  const phone = newPhone();

  beforeAll(async () => {
    b = await business();
    await submit(b, form({ name: 'Alice Anderson', phone, email: 'alice.list@example.test' }));
    await submit(b, form({ name: 'Bob Brown', email: 'bob.list@example.test' }));
    await submit(b, form({ name: '100% Real_Name', email: 'percent.list@example.test' }));
    await send('POST', b, '/leads', { name: 'Carol Clark', phone: newPhone(), source: 'walk_in' });
    const bob = (await leadsOf(b)).items.find((item) => item.contactName === 'Bob Brown');
    await send('PATCH', b, `/leads/${bob?.id}`, { status: 'won' });
  });

  it('filters by status and source', async () => {
    expect((await leadsOf(b, '?status=won')).items.map((i) => i.contactName)).toEqual([
      'Bob Brown',
    ]);
    expect((await leadsOf(b, '?source=walk_in')).items.map((i) => i.contactName)).toEqual([
      'Carol Clark',
    ]);
    expect((await leadsOf(b, '?status=new&source=web_form')).items).toHaveLength(2);
    expect((await get(b, '/leads?status=everything')).statusCode).toBe(400);
  });

  it('searches by name, email and phone, however the phone is typed', async () => {
    const names = async (q: string) =>
      (await leadsOf(b, `?q=${encodeURIComponent(q)}`)).items.map((i) => i.contactName);
    expect(await names('alice')).toEqual(['Alice Anderson']);
    expect(await names('BOB.LIST@')).toEqual(['Bob Brown']);
    expect(await names(phone.slice(-7))).toEqual(['Alice Anderson']);
    expect(await names(`(415) ${phone.slice(5, 8)}-${phone.slice(8)}`)).toEqual(['Alice Anderson']);
    expect(await names('nobody-by-this-name')).toEqual([]);
  });

  it('treats search text as text, not as a pattern or as SQL', async () => {
    const names = async (q: string) =>
      (await leadsOf(b, `?q=${encodeURIComponent(q)}`)).items.map((i) => i.contactName);
    expect(await names('%')).toEqual(['100% Real_Name']);
    expect(await names('_')).toEqual(['100% Real_Name']);
    expect(await names("' or 1=1 --")).toEqual([]);
    expect(await countRows('leads', b.tenantId)).toBe(4);
  });

  it('pages through every lead exactly once, newest first', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const query: string = `?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const result = await leadsOf(b, query);
      seen.push(...result.items.map((item) => item.id));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
    expect((await get(b, '/leads?cursor=not-a-cursor')).statusCode).toBe(400);
    expect((await get(b, '/leads?limit=1000')).statusCode).toBe(400);
  });
});

describe('permissions on leads', () => {
  let b: Business;
  let leadId: string;
  let duplicateId: string;
  let keepId: string;
  const people = {} as Record<
    'admin' | 'dispatcher' | 'technician' | 'analyst',
    Actor & { membershipId: string }
  >;

  beforeAll(async () => {
    b = await business();
    const email = uniqueEmail('perm');
    await submit(b, form({ email }));
    await submit(b, form({ email }));
    leadId = (await leadsOf(b)).items[0]?.id ?? '';
    const duplicate = (await get(b, '/duplicates')).json<{
      items: Array<{ id: string; contacts: Array<{ id: string }> }>;
    }>().items[0];
    duplicateId = duplicate?.id ?? '';
    keepId = duplicate?.contacts[0]?.id ?? '';
    for (const role of ['admin', 'dispatcher', 'technician', 'analyst'] as const) {
      people[role] = await addMember(t, b, role);
    }
  });

  it.each(['technician', 'analyst'] as const)('a %s cannot read or change leads', async (role) => {
    const who = people[role];
    for (const path of ['/leads', '/leads/counts', `/leads/${leadId}`, '/duplicates']) {
      expect((await get(b, path, who)).statusCode, path).toBe(403);
    }
    const writes: Array<['POST' | 'PUT' | 'PATCH', string, unknown]> = [
      ['POST', '/leads', { name: 'X', phone: '+14155550100', source: 'phone' }],
      ['PATCH', `/leads/${leadId}`, { status: 'won' }],
      ['PUT', `/leads/${leadId}/assignee`, { membershipId: who.membershipId }],
      ['POST', `/leads/${leadId}/notes`, { text: 'Hello' }],
      ['POST', `/duplicates/${duplicateId}/merge`, { keepContactId: keepId }],
      ['POST', `/duplicates/${duplicateId}/dismiss`, undefined],
    ];
    for (const [method, path, body] of writes) {
      expect((await send(method, b, path, body, who)).statusCode, `${method} ${path}`).toBe(403);
    }
    expect((await leadsOf(b)).items.every((item) => item.status === 'new')).toBe(true);
    expect((await get(b, '/duplicates')).json<{ items: unknown[] }>().items).toHaveLength(1);
  });

  it('a dispatcher can work leads and review duplicates', async () => {
    const who = people.dispatcher;
    expect((await get(b, '/leads', who)).statusCode).toBe(200);
    expect((await get(b, '/duplicates', who)).statusCode).toBe(200);
    expect(
      (await send('POST', b, `/leads/${leadId}/notes`, { text: 'On it.' }, who)).statusCode,
    ).toBe(201);
    expect(
      (await send('PUT', b, `/leads/${leadId}/assignee`, { membershipId: who.membershipId }, who))
        .statusCode,
    ).toBe(200);
  });
});

describe('leads are isolated between businesses', () => {
  let a: Business;
  let b: Business;
  let leadB: string;
  let duplicateB: string;
  let contactB: string;

  beforeAll(async () => {
    a = await business('Alpha Leads');
    b = await business('Bravo Leads');
    const email = uniqueEmail('iso');
    await submit(a, form({ name: 'Alpha Customer' }));
    await submit(b, form({ name: 'Bravo Customer', email }));
    await submit(b, form({ name: 'Bravo Second', email }));
    leadB = (await leadsOf(b)).items[0]?.id ?? '';
    const duplicate = (await get(b, '/duplicates')).json<{
      items: Array<{ id: string; contacts: Array<{ id: string }> }>;
    }>().items[0];
    duplicateB = duplicate?.id ?? '';
    contactB = duplicate?.contacts[0]?.id ?? '';
  });

  it('a member of one business gets 404 on every lead route of another', async () => {
    for (const path of [
      '/leads',
      '/leads/counts',
      `/leads/${leadB}`,
      '/duplicates',
      '/leads?q=Bravo',
    ]) {
      expect((await get(b, path, a)).statusCode, path).toBe(404);
    }
    expect(
      (
        await send(
          'POST',
          b,
          '/leads',
          { name: 'Planted', phone: '+14155550150', source: 'phone' },
          a,
        )
      ).statusCode,
    ).toBe(404);
    expect((await send('PATCH', b, `/leads/${leadB}`, { status: 'won' }, a)).statusCode).toBe(404);
  });

  it("cannot reach another business's lead or duplicate by naming it under its own path", async () => {
    const before = JSON.stringify([(await leadsOf(b)).items, (await get(b, '/duplicates')).json()]);
    const attempts: Array<['GET' | 'POST' | 'PUT' | 'PATCH', string, unknown?]> = [
      ['GET', `/leads/${leadB}`],
      ['PATCH', `/leads/${leadB}`, { status: 'lost', lostReason: 'Hijacked' }],
      ['PUT', `/leads/${leadB}/assignee`, { membershipId: null }],
      ['POST', `/leads/${leadB}/notes`, { text: 'Planted note' }],
      ['POST', `/duplicates/${duplicateB}/merge`, { keepContactId: contactB }],
      ['POST', `/duplicates/${duplicateB}/dismiss`],
    ];
    for (const [method, path, body] of attempts) {
      const response = method === 'GET' ? await get(a, path) : await send(method, a, path, body);
      expect(response.statusCode, `${method} ${path}`).toBe(404);
    }
    expect(JSON.stringify([(await leadsOf(b)).items, (await get(b, '/duplicates')).json()])).toBe(
      before,
    );
  });

  it('lists, searches and counts only its own leads', async () => {
    expect((await leadsOf(a)).items.map((i) => i.contactName)).toEqual(['Alpha Customer']);
    expect((await leadsOf(a, '?q=Bravo')).items).toEqual([]);
    expect((await leadsOf(b, '?q=Alpha')).items).toEqual([]);
    expect((await get(a, '/leads/counts')).json()).toMatchObject({
      byStatus: { new: 1 },
      pendingDuplicates: 0,
    });
    expect((await get(b, '/leads/counts')).json()).toMatchObject({
      byStatus: { new: 2 },
      pendingDuplicates: 1,
    });
  });

  it('cannot be paged into with a cursor from another business', async () => {
    for (let i = 0; i < 3; i += 1) await submit(b, form({ name: `Bravo Extra ${i}` }));
    const first = await leadsOf(b, '?limit=2');
    expect(first.nextCursor).not.toBeNull();
    const stolen = await leadsOf(
      a,
      `?limit=50&cursor=${encodeURIComponent(first.nextCursor ?? '')}`,
    );
    expect(stolen.items.every((item) => item.contactName.startsWith('Alpha'))).toBe(true);
  });
});
