import { randomBytes } from 'node:crypto';
import { purgeExpiredEvidence } from '@quotering/core';
import { withAdmin } from '@quotering/db/testing';
import type {
  EvidenceItem,
  EvidenceRequestResponse,
  PublicUploadPage,
  PublicUploadResponse,
} from '@quotering/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, signUp, type Actor, type TestApp } from './helpers';
import { auditActions, messagesOf, setBusinessForTest } from './support';

let t: TestApp;
const START = new Date('2027-03-08T15:00:00Z');
let fixedNow = START;
const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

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
});

// Business numbers are unique across the whole database, and the test database keeps its rows
// between runs. So each test file has a number range of its own, and starts from the clock
// instead of a random place: two runs would have to start 700,000 seconds apart to overlap.
let counter = Math.floor(Date.now() / 1000) % 700000;
const newPhone = () => `+1646${String(2000000 + (counter += 1)).padStart(7, '0')}`;

// Files that are only their headers, with random bytes after so no two are the same file.
const be32 = (value: number) => [
  value >>> 24,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];
const text = (value: string) => [...value].map((character) => character.charCodeAt(0));
const file = (header: number[]) => Buffer.concat([Buffer.from(header), randomBytes(48)]);
const png = (width = 1600, height = 1200) =>
  file([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...be32(13),
    ...text('IHDR'),
    ...be32(width),
    ...be32(height),
    ...[8, 2, 0, 0, 0],
  ]);
const mp4 = () => file([0, 0, 0, 24, ...text('ftyp'), ...text('isom')]);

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
const upload = (
  owner: Actor,
  leadId: string,
  bytes: Buffer,
  type = 'image/png',
  as: Actor = owner,
  name = 'photo.png',
) =>
  call(t, 'POST', `${api(owner)}/leads/${leadId}/evidence`, {
    cookie: as.cookie,
    body: bytes,
    headers: { 'content-type': type, 'x-file-name': encodeURIComponent(name) },
  });

interface Business extends Actor {
  name: string;
  slug: string;
}

async function business(options: { withNumber?: boolean } = {}): Promise<Business> {
  const name = `Bright Plumbing ${Math.random().toString(36).slice(2, 8)}`;
  const owner = await signUp(t, { businessName: name });
  await setBusinessForTest(owner.tenantId, {
    mode: 'live',
    country: 'US',
    timeZone: 'America/New_York',
  });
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
  return { ...owner, name, slug };
}

async function lead(b: Actor, overrides: Record<string, unknown> = {}) {
  const response = await send('POST', b, '/leads', {
    name: 'Casey Customer',
    phone: newPhone(),
    source: 'phone',
    postalCode: '10001',
    message: 'Water heater is leaking',
    consent: true,
    ...overrides,
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ lead: { id: string; contactId: string } }>().lead;
}

const itemsOf = async (b: Actor, leadId: string, as: Actor = b) =>
  (await get(b, `/leads/${leadId}/evidence`, as)).json<{ items: EvidenceItem[] }>().items;
const itemOf = async (b: Actor, leadId: string, id: string) =>
  (await itemsOf(b, leadId)).find((item) => item.id === id);
const pathOf = (url: string | null) => {
  if (!url) throw new Error('No link to the file');
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
};
const READING = {
  quality: 'good',
  observations: [
    { kind: 'visible_condition', text: 'Possible staining below the valve', certainty: 'possible' },
  ],
  equipment: { type: 'Water heater', brand: 'Acme', model: null },
  summary: 'A water heater with staining underneath.',
};

describe('uploading', () => {
  it('keeps a photo, records where it came from and hands out a short-lived link to it', async () => {
    const b = await business();
    const customer = await lead(b);
    const bytes = png();
    const response = await upload(b, customer.id, bytes, 'image/png', b, 'Heater (front).png');
    expect(response.statusCode).toBe(201);
    const item = response.json<EvidenceItem>();
    expect(item).toMatchObject({
      leadId: customer.id,
      kind: 'image',
      contentType: 'image/png',
      sizeBytes: bytes.length,
      width: 1600,
      height: 1200,
      originalName: 'Heater (front).png',
      source: 'staff',
      needsRetake: false,
      analysisStatus: 'pending',
      analysis: null,
      reviewStatus: 'not_reviewed',
    });
    expect(t.storage.files.size).toBe(1);
    const [key] = [...t.storage.files.keys()];
    expect(key).toBe(`${b.tenantId}/${customer.id}/${item.id}.png`);

    const served = await call(t, 'GET', pathOf(item.url));
    expect(served.statusCode).toBe(200);
    expect(served.rawPayload.equals(bytes)).toBe(true);
    expect(served.headers).toMatchObject({
      'content-type': 'image/png',
      'x-content-type-options': 'nosniff',
      'content-disposition': 'inline',
      'content-security-policy': "default-src 'none'; sandbox",
    });

    const timeline = (await get(b, `/leads/${customer.id}`)).json<{
      timeline: Array<{ type: string }>;
    }>().timeline;
    expect(timeline.map((event) => event.type)).toContain('evidence_added');
    expect(await auditActions({ tenantId: b.tenantId })).toContain('evidence.added');
  });

  it('recognises the same file sent twice', async () => {
    const b = await business();
    const customer = await lead(b);
    const bytes = png();
    const first = await upload(b, customer.id, bytes);
    const second = await upload(b, customer.id, bytes);
    expect([first.statusCode, second.statusCode]).toEqual([201, 200]);
    expect(second.json<EvidenceItem>().id).toBe(first.json<EvidenceItem>().id);
    expect(await itemsOf(b, customer.id)).toHaveLength(1);
    // The same file for another lead is that lead's own.
    expect((await upload(b, (await lead(b)).id, bytes)).statusCode).toBe(201);
  });

  it('refuses what is not a photo or a video, whatever it claims to be', async () => {
    const b = await business();
    const customer = await lead(b);
    const before = t.storage.files.size;
    const html = Buffer.from('<html><script>alert(1)</script></html>'.padEnd(80));
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'.padEnd(80));

    // A type that is not on the list is not read at all.
    for (const type of ['text/html', 'image/svg+xml', 'application/pdf', 'image/gif']) {
      expect((await upload(b, customer.id, svg, type)).statusCode, type).toBe(415);
    }
    // A file dressed up as an accepted type is refused once its bytes are seen.
    const disguised = await upload(b, customer.id, html, 'image/png');
    expect(disguised.statusCode).toBe(422);
    expect(
      disguised.json<{ error: { details: Array<{ message: string }> } }>().error.details,
    ).toEqual([{ path: 'file', message: 'type_mismatch' }]);
    expect((await upload(b, customer.id, png(), 'image/jpeg')).statusCode).toBe(422);
    expect((await upload(b, customer.id, mp4(), 'image/png')).statusCode).toBe(422);
    expect((await upload(b, customer.id, Buffer.alloc(0))).statusCode).toBe(422);
    const tooLarge = Buffer.concat([png(), Buffer.alloc(10 * 1024 * 1024)]);
    expect((await upload(b, customer.id, tooLarge)).statusCode).toBe(422);

    expect(t.storage.files.size).toBe(before);
    expect(await itemsOf(b, customer.id)).toHaveLength(0);
  });

  it('keeps a video without reading it, and a photo too small with a request for another', async () => {
    const b = await business();
    const customer = await lead(b);
    const video = (await upload(b, customer.id, mp4(), 'video/mp4')).json<EvidenceItem>();
    expect(video).toMatchObject({
      kind: 'video',
      analysisStatus: 'not_applicable',
      needsRetake: false,
      width: null,
    });
    const small = (await upload(b, customer.id, png(320, 240))).json<EvidenceItem>();
    expect(small).toMatchObject({ needsRetake: true, analysisStatus: 'not_applicable' });
    expect(t.pendingJobs).toHaveLength(0);
  });

  it('records nothing when the file cannot be stored', async () => {
    const b = await business();
    const customer = await lead(b);
    t.storage.failNextPut = true;
    expect((await upload(b, customer.id, png())).statusCode).toBe(500);
    expect(await itemsOf(b, customer.id)).toHaveLength(0);
    expect(t.pendingJobs).toHaveLength(0);
  });

  it('is closed to other businesses and to roles without access', async () => {
    const b = await business();
    const other = await business();
    const customer = await lead(b);
    const item = (await upload(b, customer.id, png())).json<EvidenceItem>();

    expect((await get(other, `/leads/${customer.id}/evidence`)).statusCode).toBe(404);
    expect((await get(b, `/leads/${customer.id}/evidence`, other)).statusCode).toBe(404);
    expect((await upload(other, customer.id, png())).statusCode).toBe(404);
    expect((await upload(b, customer.id, png(), 'image/png', other)).statusCode).toBe(404);
    expect(
      (await send('PUT', other, `/evidence/${item.id}/review`, { reviewed: null })).statusCode,
    ).toBe(404);
    expect((await send('DELETE', other, `/evidence/${item.id}`)).statusCode).toBe(404);
    expect(
      (await send('POST', other, '/evidence-requests', { leadId: customer.id })).statusCode,
    ).toBe(404);
    expect((await call(t, 'GET', `${api(b)}/leads/${customer.id}/evidence`)).statusCode).toBe(401);

    const analyst = await addMember(t, b, 'analyst');
    expect((await get(b, `/leads/${customer.id}/evidence`, analyst)).statusCode).toBe(403);
    expect((await upload(b, customer.id, png(), 'image/png', analyst)).statusCode).toBe(403);
    // A technician adds photos only where they have a visit.
    const technician = await addMember(t, b, 'technician');
    expect((await upload(b, customer.id, png(), 'image/png', technician)).statusCode).toBe(404);
    expect(
      (await send('PUT', b, `/evidence/${item.id}/review`, { reviewed: null }, technician))
        .statusCode,
    ).toBe(403);
    expect(
      (await send('DELETE', b, `/evidence/${item.id}`, undefined, technician)).statusCode,
    ).toBe(403);
    expect(await itemsOf(b, customer.id)).toHaveLength(1);
  });

  it('lets a technician see and add files, and write notes, only for their own visits', async () => {
    const b = await business();
    await send('PUT', b, '/hours', {
      intervals: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '17:00' })),
    });
    await send('PUT', b, '/service-areas', { areas: [{ kind: 'postal_code', value: '10001' }] });
    const service = await send('POST', b, '/services', { name: 'Repair', durationMinutes: 60 });
    const serviceId = service.json<{ id: string }>().id;
    const technician = await addMember(t, b, 'technician');
    const elsewhere = await addMember(t, b, 'technician');
    for (const member of [technician, elsewhere]) {
      const skills = await send('PUT', b, `/members/${member.membershipId}/skills`, {
        serviceIds: [serviceId],
      });
      expect(skills.statusCode).toBe(200);
    }
    const visited = await lead(b);
    const unvisited = await lead(b);
    await upload(b, visited.id, png());
    await upload(b, unvisited.id, png());
    const booked = await send('POST', b, '/appointments', {
      leadId: visited.id,
      serviceId,
      startsAt: '2027-03-15T13:00:00.000Z',
      technicianMembershipId: technician.membershipId,
      idempotencyKey: `appt_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`,
    });
    expect(booked.statusCode).toBe(201);

    expect(await itemsOf(b, visited.id, technician)).toHaveLength(1);
    expect((await get(b, `/leads/${unvisited.id}/evidence`, technician)).statusCode).toBe(404);
    expect((await get(b, `/leads/${visited.id}/evidence`, elsewhere)).statusCode).toBe(404);

    const photo = png(900, 700);
    expect((await upload(b, unvisited.id, photo, 'image/png', technician)).statusCode).toBe(404);
    expect((await upload(b, visited.id, photo, 'image/png', elsewhere)).statusCode).toBe(404);
    expect((await upload(b, visited.id, photo, 'image/png', technician)).statusCode).toBe(201);

    const visit = `/appointments/${booked.json<{ id: string }>().id}`;
    const text = 'Replaced the valve. Needs a new hose next time.';
    expect(
      (await send('POST', b, `/leads/${visited.id}/notes`, { text: 'Pays late' })).statusCode,
    ).toBe(201);
    const written = await send('POST', b, `${visit}/notes`, { text }, technician);
    expect(written.statusCode, written.body).toBe(200);
    // The office's own notes about the lead are not shown to a technician.
    const seen = await get(b, visit, technician);
    expect(seen.json<{ visitNotes: unknown[] }>().visitNotes).toEqual([
      expect.objectContaining({ text, authorName: 'Test technician' }),
    ]);
    expect(seen.body).not.toContain('Pays late');
    expect((await get(b, `/leads/${visited.id}`)).body).toContain(text);
    expect((await send('POST', b, `${visit}/notes`, { text }, elsewhere)).statusCode).toBe(404);
    expect((await send('POST', b, `${visit}/notes`, { text: ' ' }, technician)).statusCode).toBe(
      400,
    );
  });
});

describe('links to files', () => {
  it('stop working after a few minutes, and never open anything else', async () => {
    const b = await business();
    const other = await business();
    const customer = await lead(b);
    const item = (await upload(b, customer.id, png())).json<EvidenceItem>();
    const theirs = (await upload(other, (await lead(other)).id, png())).json<EvidenceItem>();
    const url = new URL(item.url ?? '');
    expect(url.pathname).toBe(`/api/v1/files/${b.tenantId}/${item.id}`);
    const query = url.search;

    // The signature of one file does not open another, in this business or any other.
    for (const path of [
      `/api/v1/files/${other.tenantId}/${theirs.id}${query}`,
      `/api/v1/files/${other.tenantId}/${item.id}${query}`,
      `/api/v1/files/${b.tenantId}/${theirs.id}${query}`,
    ]) {
      expect((await call(t, 'GET', path)).statusCode, path).toBe(404);
    }
    const later = new URLSearchParams(query);
    later.set('exp', String(Number(later.get('exp')) + 3600));
    expect((await call(t, 'GET', `${url.pathname}?${later.toString()}`)).statusCode).toBe(404);
    expect((await call(t, 'GET', url.pathname)).statusCode).toBe(400);

    fixedNow = new Date(START.getTime() + 9 * MINUTE);
    expect((await call(t, 'GET', pathOf(item.url))).statusCode).toBe(200);
    fixedNow = new Date(START.getTime() + 11 * MINUTE);
    expect((await call(t, 'GET', pathOf(item.url))).statusCode).toBe(404);
    // Asking again as a signed-in member gives a fresh link.
    const fresh = await itemOf(b, customer.id, item.id);
    expect(fresh?.url).not.toBe(item.url);
    expect((await call(t, 'GET', pathOf(fresh?.url ?? null))).statusCode).toBe(200);
  });
});

describe('reading a photo', () => {
  it('stores what the model reports as unconfirmed, until a person reviews it', async () => {
    const b = await business();
    const reviewer = await addMember(t, b, 'admin');
    const dispatcher = await addMember(t, b, 'dispatcher');
    const customer = await lead(b);
    const item = (await upload(b, customer.id, png())).json<EvidenceItem>();
    expect(t.pendingJobs.map((job) => job.name)).toEqual(['evidence.analyse']);
    t.ai.visionScript.push(READING);
    expect(await t.runJobs()).toEqual(['done']);

    const read = await itemOf(b, customer.id, item.id);
    expect(read).toMatchObject({
      analysisStatus: 'done',
      analysis: READING,
      reviewStatus: 'not_reviewed',
      reviewed: null,
      needsRetake: false,
    });

    const corrected = {
      ...READING,
      equipment: { type: 'Water heater', brand: 'Bolt', model: 'B-40' },
    };
    // Reviewing is for owners and admins. A dispatcher can see the reading, not confirm it.
    expect(
      (await send('PUT', b, `/evidence/${item.id}/review`, { reviewed: corrected }, dispatcher))
        .statusCode,
    ).toBe(403);
    const reviewed = await send(
      'PUT',
      b,
      `/evidence/${item.id}/review`,
      { reviewed: corrected, note: ' Brand was misread. ' },
      reviewer,
    );
    expect(reviewed.statusCode).toBe(200);
    expect(reviewed.json<EvidenceItem>()).toMatchObject({
      reviewStatus: 'reviewed',
      reviewed: corrected,
      reviewNote: 'Brand was misread.',
      reviewedByName: 'Test admin',
      reviewedAt: START.toISOString(),
      // What the model said is kept beside the correction.
      analysis: READING,
    });
    expect(await auditActions({ tenantId: b.tenantId })).toContain('evidence.reviewed');
  });

  it('does not accept a diagnosis or a price, from the model or from a reviewer', async () => {
    const b = await business();
    const customer = await lead(b);
    const item = (await upload(b, customer.id, png())).json<EvidenceItem>();
    t.ai.visionScript.push(
      { ...READING, diagnosis: 'Failed pressure valve' },
      { ...READING, summary: 'This will cost about $400 to repair.' },
    );
    expect(await t.runJobs()).toEqual(['failed']);
    expect(await itemOf(b, customer.id, item.id)).toMatchObject({
      analysisStatus: 'failed',
      analysis: null,
    });

    const withDiagnosis = await send('PUT', b, `/evidence/${item.id}/review`, {
      reviewed: { ...READING, diagnosis: 'Failed valve' },
    });
    expect(withDiagnosis.statusCode).toBe(400);
    expect((await itemOf(b, customer.id, item.id))?.reviewStatus).toBe('not_reviewed');
  });

  it('asks for another photo when the model cannot make this one out', async () => {
    const b = await business();
    const customer = await lead(b);
    const item = (await upload(b, customer.id, png())).json<EvidenceItem>();
    t.ai.visionScript.push({
      quality: 'blurry',
      observations: [],
      equipment: null,
      summary: 'The photo is out of focus.',
    });
    expect(await t.runJobs()).toEqual(['done']);
    expect(await itemOf(b, customer.id, item.id)).toMatchObject({
      analysisStatus: 'done',
      needsRetake: true,
    });
  });

  it('says so when no model is set up to look at photos, and reads a photo only once', async () => {
    const b = await business();
    const customer = await lead(b);
    const item = (await upload(b, customer.id, png())).json<EvidenceItem>();
    const job = { ...t.pendingJobs[0]! };
    expect(await t.runJobs()).toEqual(['unavailable']);
    expect(await itemOf(b, customer.id, item.id)).toMatchObject({
      analysisStatus: 'unavailable',
      analysis: null,
    });
    // Delivered again by the queue: nothing is read.
    t.ai.visionScript.push(READING);
    t.pendingJobs.push(job);
    expect(await t.runJobs()).toEqual(['skipped']);
    // The one request is the first run's; the second delivery asked nothing.
    expect(t.ai.visionRequests).toHaveLength(1);
    expect(t.ai.visionScript).toHaveLength(1);
  });
});

describe('asking a customer for photos', () => {
  const ask = (b: Actor, leadId: string, note: string | null = null, as: Actor = b) =>
    send('POST', b, '/evidence-requests', { leadId, note }, as);
  const tokenOf = (link: string) => link.split('/').at(-1) ?? '';
  const page = (slug: string, token: string) =>
    call(t, 'GET', `/api/v1/public/b/${slug}/upload`, { headers: { 'x-link-token': token } });
  const give = (slug: string, token: string, bytes: Buffer, type = 'image/png') =>
    call(t, 'POST', `/api/v1/public/b/${slug}/upload`, {
      body: bytes,
      headers: { 'x-link-token': token, 'content-type': type },
    });

  it('texts a link when the rules allow, and takes the customer’s photos through it', async () => {
    const b = await business({ withNumber: true });
    const phone = newPhone();
    const customer = await lead(b, { phone });
    const asked = await ask(b, customer.id, 'The label on the side of the heater, please.');
    expect(asked.statusCode).toBe(201);
    const request = asked.json<EvidenceRequestResponse>();
    expect(request).toMatchObject({
      delivery: 'queued',
      expiresAt: new Date(START.getTime() + 7 * DAY).toISOString(),
    });
    expect(request.link).toMatch(new RegExp(`^${t.config.WEB_ORIGIN}/u/${b.slug}/[\\w-]{43}$`));
    await t.runJobs();
    expect(t.sender.to(phone).map((message) => message.body)).toEqual([
      `${b.name}: photos help us prepare for your job. You can send them here: ${request.link}`,
    ]);

    const token = tokenOf(request.link);
    expect((await page(b.slug, token)).json<PublicUploadPage>()).toEqual({
      businessName: b.name,
      note: 'The label on the side of the heater, please.',
      remaining: 10,
      expiresAt: request.expiresAt,
    });
    const bytes = png();
    const given = await give(b.slug, token, bytes);
    expect(given.statusCode).toBe(201);
    expect(given.json<PublicUploadResponse>()).toEqual({
      received: true,
      remaining: 9,
      needsRetake: false,
    });
    // The same photo again does not use up the link.
    expect((await give(b.slug, token, bytes)).json<PublicUploadResponse>().remaining).toBe(9);
    expect((await give(b.slug, token, png(200, 200))).json<PublicUploadResponse>()).toEqual({
      received: true,
      remaining: 8,
      needsRetake: true,
    });

    const items = await itemsOf(b, customer.id);
    expect(items.map((item) => item.source)).toEqual(['customer_link', 'customer_link']);
    const timeline = (await get(b, `/leads/${customer.id}`)).json<{
      timeline: Array<{ type: string }>;
    }>().timeline;
    expect(timeline.map((event) => event.type)).toEqual(
      expect.arrayContaining(['evidence_requested', 'evidence_added']),
    );
  });

  it('holds the text back without the customer’s agreement, and still gives staff the link', async () => {
    const b = await business({ withNumber: true });
    const customer = await lead(b, { consent: false });
    const request = (await ask(b, customer.id)).json<EvidenceRequestResponse>();
    expect(request).toMatchObject({ delivery: 'blocked', blockedReason: 'no_consent' });
    await t.runJobs();
    expect(t.sender.sent).toHaveLength(0);
    const texts = (await messagesOf(b.tenantId)).filter((m) => m.purpose === 'evidence_request');
    expect(texts.map((m) => [m.status, m.blocked_reason])).toEqual([['blocked', 'no_consent']]);
    expect((await page(b.slug, tokenOf(request.link))).statusCode).toBe(200);
  });

  it('opens only with the right link, for the right business, until it runs out', async () => {
    const b = await business();
    const other = await business();
    const customer = await lead(b);
    const token = tokenOf((await ask(b, customer.id)).json<EvidenceRequestResponse>().link);
    const wrong = `${token.slice(0, -4)}${token.endsWith('AAAA') ? 'BBBB' : 'AAAA'}`;

    expect((await page(b.slug, wrong)).statusCode).toBe(404);
    expect((await page(other.slug, token)).statusCode).toBe(404);
    expect((await give(other.slug, token, png())).statusCode).toBe(404);
    expect((await give(b.slug, wrong, png())).statusCode).toBe(404);
    expect((await call(t, 'GET', `/api/v1/public/b/${b.slug}/upload`)).statusCode).toBe(400);
    // The same checks on what is sent as for staff.
    const html = Buffer.from('<html></html>'.padEnd(80));
    expect((await give(b.slug, token, html, 'image/png')).statusCode).toBe(422);
    expect((await give(b.slug, token, html, 'text/html')).statusCode).toBe(415);

    fixedNow = new Date(START.getTime() + 7 * DAY - MINUTE);
    expect((await give(b.slug, token, png())).statusCode).toBe(201);
    fixedNow = new Date(START.getTime() + 7 * DAY);
    expect((await page(b.slug, token)).statusCode).toBe(404);
    expect((await give(b.slug, token, png())).statusCode).toBe(404);
    expect(t.storage.files.size).toBeGreaterThan(0);
  });

  it('takes ten files and no more, even when they arrive together', async () => {
    const b = await business();
    const customer = await lead(b);
    const token = tokenOf((await ask(b, customer.id)).json<EvidenceRequestResponse>().link);
    const results = await Promise.all(Array.from({ length: 12 }, () => give(b.slug, token, png())));
    const codes = results.map((response) => response.statusCode).sort();
    expect(codes).toEqual([...new Array<number>(10).fill(201), 422, 422]);
    expect(await itemsOf(b, customer.id)).toHaveLength(10);
    expect((await page(b.slug, token)).json<PublicUploadPage>().remaining).toBe(0);
  });

  it('can be asked for by a dispatcher, not by an analyst or a technician', async () => {
    const b = await business();
    const customer = await lead(b);
    expect((await ask(b, customer.id, null, await addMember(t, b, 'dispatcher'))).statusCode).toBe(
      201,
    );
    for (const role of ['analyst', 'technician'] as const) {
      expect((await ask(b, customer.id, null, await addMember(t, b, role))).statusCode).toBe(403);
    }
  });
});

describe('removing files', () => {
  const stored = (tenantId: string) =>
    [...t.storage.files.keys()].filter((key) => key.startsWith(tenantId));

  it('removes the file itself and keeps a record that it existed', async () => {
    const b = await business();
    const customer = await lead(b);
    const item = (await upload(b, customer.id, png())).json<EvidenceItem>();
    t.pendingJobs.length = 0;
    const link = pathOf(item.url);
    expect((await send('DELETE', b, `/evidence/${item.id}`)).statusCode).toBe(200);

    expect(stored(b.tenantId)).toHaveLength(0);
    expect((await call(t, 'GET', link)).statusCode).toBe(404);
    const after = await itemOf(b, customer.id, item.id);
    expect(after).toMatchObject({ url: null, analysis: null });
    expect(await auditActions({ tenantId: b.tenantId })).toContain('evidence.removed');
    // Removing it again is not an error, and the same photo can be sent again.
    expect((await send('DELETE', b, `/evidence/${item.id}`)).statusCode).toBe(200);
  });

  it('removes files past the period the business chose, and only that business’s', async () => {
    const b = await business();
    const keeps = await business();
    expect((await get(b, '/evidence-settings')).json()).toEqual({ retentionDays: null });
    expect((await send('PUT', b, '/evidence-settings', { retentionDays: 7 })).statusCode).toBe(400);
    expect((await send('PUT', b, '/evidence-settings', { retentionDays: 30 })).json()).toEqual({
      retentionDays: 30,
    });
    const dispatcher = await addMember(t, b, 'dispatcher');
    expect(
      (await send('PUT', b, '/evidence-settings', { retentionDays: 90 }, dispatcher)).statusCode,
    ).toBe(403);

    const customer = await lead(b);
    await upload(b, customer.id, png());
    await upload(keeps, (await lead(keeps)).id, png());
    // Five days on. (Not more: the session used here lapses after seven idle days.)
    fixedNow = new Date(START.getTime() + 5 * DAY);
    await upload(b, customer.id, png());

    const deps = { ...t.app.evidence, now: () => fixedNow };
    // Only these two: the shared test database holds thousands of other businesses.
    const both = [b.tenantId, keeps.tenantId];
    fixedNow = new Date(START.getTime() + 29 * DAY);
    await purgeExpiredEvidence(deps, both);
    expect(stored(b.tenantId)).toHaveLength(2);
    fixedNow = new Date(START.getTime() + 31 * DAY);
    await purgeExpiredEvidence(deps, both);
    expect(stored(b.tenantId)).toHaveLength(1);
    expect(stored(keeps.tenantId)).toHaveLength(1);
    const rows = await withAdmin(async (admin) => {
      const result = await admin.query(
        'select storage_key is null as gone from evidence_items where tenant_id = $1 order by created_at',
        [b.tenantId],
      );
      return result.rows.map((row: { gone: boolean }) => row.gone);
    });
    expect(rows).toEqual([true, false]);
  });
});
