import { CalendarError } from '@quotering/core';
import { withAdmin } from '@quotering/db/testing';
import type { Appointment, AppointmentDetail } from '@quotering/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addMember, call, createTestApp, signUp, type Actor, type TestApp } from './helpers';
import { auditActions, messagesOf, setBusinessForTest } from './support';

let t: TestApp;
/** Monday 8 March 2027, 10:00 in New York (winter time). Clocks go forward on Sunday the 14th. */
const MONDAY_MORNING = new Date('2027-03-08T15:00:00Z');
let fixedNow = MONDAY_MORNING;

beforeAll(async () => {
  t = await createTestApp({ now: () => fixedNow });
});
afterAll(async () => {
  await t.close();
});
beforeEach(() => {
  fixedNow = MONDAY_MORNING;
  t.sender.clear();
  t.calendar.clear();
  t.pendingJobs.length = 0;
});

// Business numbers are unique across the whole database, and the test database keeps its rows
// between runs. So each test file has a number range of its own, and starts from the clock
// instead of a random place: two runs would have to start 700,000 seconds apart to overlap.
let counter = Math.floor(Date.now() / 1000) % 700000;
const newPhone = () => `+1212${String(9000000 + (counter += 1)).padStart(7, '0')}`;
const newKey = () => `appt_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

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

type Member = Actor & { membershipId: string };
interface Business extends Actor {
  name: string;
  serviceId: string;
  technician: Member;
}

/**
 * A live New York business, open Monday to Friday 9 to 5, covering postal code 10001, with one
 * one-hour service and one technician who can do it.
 */
async function business(settings: Record<string, unknown> = {}): Promise<Business> {
  const name = `Bright Plumbing ${Math.random().toString(36).slice(2, 8)}`;
  const owner = await signUp(t, { businessName: name });
  await setBusinessForTest(owner.tenantId, {
    mode: 'live',
    country: 'US',
    timeZone: 'America/New_York',
  });
  const hours = await send('PUT', owner, '/hours', {
    intervals: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opens: '09:00', closes: '17:00' })),
  });
  expect(hours.statusCode).toBe(200);
  await send('PUT', owner, '/service-areas', { areas: [{ kind: 'postal_code', value: '10001' }] });
  const service = await send('POST', owner, '/services', {
    name: 'Boiler service',
    durationMinutes: 60,
  });
  expect(service.statusCode).toBe(201);
  const serviceId = service.json<{ id: string }>().id;
  const technician = await addMember(t, owner, 'technician');
  const skills = await send('PUT', owner, `/members/${technician.membershipId}/skills`, {
    serviceIds: [serviceId],
  });
  expect(skills.statusCode).toBe(200);
  if (Object.keys(settings).length > 0) {
    expect((await send('PUT', owner, '/scheduling-settings', settings)).statusCode).toBe(200);
  }
  return { ...owner, name, serviceId, technician };
}

async function lead(b: Actor, overrides: Record<string, unknown> = {}) {
  const response = await send('POST', b, '/leads', {
    name: 'Casey Customer',
    phone: newPhone(),
    source: 'phone',
    postalCode: '10001',
    message: 'Boiler makes a banging noise',
    consent: true,
    ...overrides,
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ lead: { id: string; contactId: string } }>().lead;
}

/** Monday 15 March 2027, 9:00 in New York, which is summer time by then. */
const NEXT_MONDAY_9 = '2027-03-15T13:00:00.000Z';
const FRIDAY_9 = '2027-03-12T14:00:00.000Z';
const SATURDAY_9 = '2027-03-13T14:00:00.000Z';

async function book(b: Business, overrides: Record<string, unknown> = {}, as: Actor = b) {
  const leadId = (overrides.leadId as string | undefined) ?? (await lead(b)).id;
  return send(
    'POST',
    b,
    '/appointments',
    {
      leadId,
      serviceId: b.serviceId,
      startsAt: NEXT_MONDAY_9,
      idempotencyKey: newKey(),
      ...overrides,
    },
    as,
  );
}
const listed = async (b: Actor, query: string, as: Actor = b) =>
  (await get(b, `/appointments?${query}`, as)).json<{ items: Appointment[] }>().items;
const syncStatusOf = async (b: Actor, id: string) =>
  (await get(b, `/appointments/${id}`)).json<AppointmentDetail>().appointment.syncStatus;

describe('offering times', () => {
  it('follows the business clock across the change to summer time', async () => {
    const b = await business();
    const response = await get(
      b,
      `/appointments/slots?serviceId=${b.serviceId}&from=2027-03-12&days=4`,
    );
    expect(response.statusCode).toBe(200);
    const { slots, timeZone, durationMinutes, technicians } = response.json<{
      slots: Array<{ startsAt: string; endsAt: string; technicianIds: string[] }>;
      timeZone: string;
      durationMinutes: number;
      technicians: Array<{ membershipId: string }>;
    }>();
    expect(timeZone).toBe('America/New_York');
    expect(durationMinutes).toBe(60);
    expect(technicians.map((member) => member.membershipId)).toEqual([b.technician.membershipId]);

    const starts = slots.map((slot) => slot.startsAt);
    // Friday in winter time: 9:00 is 14:00 UTC. Monday in summer time: 9:00 is 13:00 UTC.
    expect(starts[0]).toBe(FRIDAY_9);
    expect(starts).toContain(NEXT_MONDAY_9);
    expect(starts).not.toContain('2027-03-15T14:00:00.000Z'.replace('14', '12'));
    // The last visit of a day ends at closing time: it starts at 16:00 local.
    expect(starts).toContain('2027-03-12T21:00:00.000Z');
    expect(starts).not.toContain('2027-03-12T21:30:00.000Z');
    // Nothing at the weekend.
    expect(
      starts.some((start) => start.startsWith('2027-03-13') || start.startsWith('2027-03-14')),
    ).toBe(false);
    expect(slots.every((slot) => slot.technicianIds.length === 1)).toBe(true);
  });

  it('leaves out booked times, travel buffers, short notice and people without the skill', async () => {
    const b = await business({ bufferMinutes: 30, minNoticeMinutes: 120 });
    await addMember(t, b, 'technician'); // no skills
    expect((await book(b, { startsAt: '2027-03-08T18:00:00.000Z' })).statusCode).toBe(201); // 13:00
    const { slots } = (
      await get(b, `/appointments/slots?serviceId=${b.serviceId}&from=2027-03-08&days=1`)
    ).json<{ slots: Array<{ startsAt: string }> }>();
    const today = slots.map((slot) => slot.startsAt.slice(11, 16));
    // Now is 10:00 local (15:00 UTC). Two hours' notice: nothing before 12:00 local (17:00 UTC).
    // The 13:00 visit with a 30-minute buffer blocks starts from 11:30 up to 14:30 local.
    expect(today).toEqual(['19:30', '20:00', '20:30', '21:00']);

    expect((await get(b, '/appointments/slots?from=2027-13-40')).statusCode).toBe(400);
    expect(
      (await get(b, `/appointments/slots?serviceId=${b.tenantId}&from=2027-03-08`)).statusCode,
    ).toBe(404);
  });

  it('offers nothing until a time zone and hours exist', async () => {
    const owner = await signUp(t);
    const response = await get(owner, '/appointments/slots?from=2027-03-08');
    expect(response.json()).toMatchObject({ timeZone: null, slots: [] });
  });
});

describe('booking', () => {
  it('books a visit, moves the lead on and records it', async () => {
    const b = await business();
    const customer = await lead(b);
    const key = newKey();
    const response = await book(b, {
      leadId: customer.id,
      idempotencyKey: key,
      address: '12 Main Street',
      notes: 'Dog in the garden',
    });
    expect(response.statusCode).toBe(201);
    const appointment = response.json<Appointment>();
    expect(appointment).toMatchObject({
      status: 'scheduled',
      startsAt: NEXT_MONDAY_9,
      endsAt: '2027-03-15T14:00:00.000Z',
      timeZone: 'America/New_York',
      technicianMembershipId: b.technician.membershipId,
      technicianName: 'Test technician',
      serviceName: 'Boiler service',
      contactName: 'Casey Customer',
      policyReasons: [],
      syncStatus: 'not_needed',
    });

    // The same request again returns the same appointment.
    const again = await book(b, { leadId: customer.id, idempotencyKey: key });
    expect(again.statusCode).toBe(200);
    expect(again.json<Appointment>().id).toBe(appointment.id);
    expect(await listed(b, 'from=2027-03-15&days=1')).toHaveLength(1);

    const leadPage = (await get(b, `/leads/${customer.id}`)).json<{
      lead: { status: string };
      timeline: Array<{ type: string }>;
    }>();
    expect(leadPage.lead.status).toBe('booked');
    expect(leadPage.timeline.map((event) => event.type)).toContain('appointment_booked');
    expect(await auditActions({ tenantId: b.tenantId })).toContain('appointment.booked');

    const detail = (await get(b, `/appointments/${appointment.id}`)).json<AppointmentDetail>();
    expect(detail.brief).toMatchObject({
      request: 'Boiler makes a banging noise',
      email: null,
    });
    expect(detail.brief.phone).toMatch(/^\+1212/);
  });

  it('lets exactly one of two simultaneous requests for the same technician and time succeed', async () => {
    const b = await business();
    const [first, second] = [await lead(b), await lead(b)];
    for (let round = 0; round < 3; round += 1) {
      const startsAt = `2027-03-1${6 + round}T13:00:00.000Z`;
      const results = await Promise.all([
        book(b, { leadId: first.id, startsAt, technicianMembershipId: b.technician.membershipId }),
        book(b, { leadId: second.id, startsAt }),
      ]);
      expect(results.map((result) => result.statusCode).sort()).toEqual([201, 409]);
    }
    expect(await listed(b, 'from=2027-03-16&days=3')).toHaveLength(3);

    // Overlapping, not only identical, times are refused: 9:30 against a 9:00 to 10:00 visit.
    const overlapping = await book(b, { startsAt: '2027-03-16T13:30:00.000Z' });
    expect(overlapping.statusCode).toBe(409);
    expect(overlapping.json<{ error: { message: string } }>().error.message).toBe(
      'No technician is free at that time',
    );
    // Back to back is fine.
    expect((await book(b, { startsAt: '2027-03-16T14:00:00.000Z' })).statusCode).toBe(201);
  });

  it('gives two simultaneous requests to two technicians when both are free', async () => {
    const b = await business();
    const other = await addMember(t, b, 'technician');
    await send('PUT', b, `/members/${other.membershipId}/skills`, { serviceIds: [b.serviceId] });
    const results = await Promise.all([book(b), book(b), book(b)]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 201, 409]);
    const technicians = results
      .filter((result) => result.statusCode === 201)
      .map((result) => result.json<Appointment>().technicianMembershipId);
    expect(new Set(technicians).size).toBe(2);
  });

  it('holds a request outside the rules for a person, or refuses it, as the business chose', async () => {
    const b = await business();
    const weekend = await book(b, { startsAt: SATURDAY_9 });
    expect(weekend.statusCode).toBe(201);
    expect(weekend.json<Appointment>()).toMatchObject({
      status: 'pending_approval',
      policyReasons: ['outside_hours'],
    });
    // Waiting for approval holds no time and tells the customer nothing.
    expect((await book(b, { startsAt: SATURDAY_9 })).statusCode).toBe(201);
    expect(t.pendingJobs).toHaveLength(0);

    const far = await book(b, { leadId: (await lead(b, { postalCode: '90210' })).id });
    expect(far.json<Appointment>().policyReasons).toEqual(['outside_area']);
    const soon = await book(b, { startsAt: '2027-03-08T15:30:00.000Z' });
    expect(soon.json<Appointment>().policyReasons).toEqual(['short_notice']);
    const distant = await book(b, { startsAt: '2027-06-14T13:00:00.000Z' });
    expect(distant.json<Appointment>().policyReasons).toEqual(['too_far_ahead']);
    expect((await book(b, { startsAt: '2027-03-01T14:00:00.000Z' })).statusCode).toBe(422);

    const strict = await business({ outOfPolicy: 'refuse' });
    const refused = await book(strict, { startsAt: SATURDAY_9 });
    expect(refused.statusCode).toBe(422);
    expect(refused.json<{ error: { message: string } }>().error.message).toBe(
      'This time is outside the booking rules: Outside opening hours',
    );
    expect(await listed(strict, 'from=2027-03-13&days=1')).toHaveLength(0);
  });

  it('needs a person to approve a visit nobody is trained for, and to say who goes', async () => {
    const b = await business();
    const other = await send('POST', b, '/services', { name: 'Gas safety check' });
    const serviceId = other.json<{ id: string }>().id;
    const requested = await book(b, { serviceId });
    const appointment = requested.json<Appointment>();
    expect(appointment).toMatchObject({
      status: 'pending_approval',
      policyReasons: ['no_skilled_technician'],
      technicianMembershipId: null,
    });
    const path = `/appointments/${appointment.id}/approve`;
    expect((await send('POST', b, path, {})).statusCode).toBe(422);
    const approved = await send('POST', b, path, {
      technicianMembershipId: b.technician.membershipId,
    });
    expect(approved.json<Appointment>()).toMatchObject({
      status: 'scheduled',
      technicianMembershipId: b.technician.membershipId,
    });
    expect((await send('POST', b, path, {})).statusCode).toBe(422);
    expect(await auditActions({ tenantId: b.tenantId })).toContain('appointment.approved');

    // Approval cannot put two visits on one person: the time is now taken.
    const clash = (await book(b, { serviceId })).json<Appointment>();
    expect(
      (
        await send('POST', b, `/appointments/${clash.id}/approve`, {
          technicianMembershipId: b.technician.membershipId,
        })
      ).statusCode,
    ).toBe(409);
  });

  it('books an emergency at any hour only for a service marked for emergencies', async () => {
    const b = await business();
    const urgent = await send('POST', b, '/services', {
      name: 'Burst pipe',
      durationMinutes: 60,
      emergencyEligible: true,
    });
    const urgentId = urgent.json<{ id: string }>().id;
    await send('PUT', b, `/members/${b.technician.membershipId}/skills`, {
      serviceIds: [b.serviceId, urgentId],
    });
    const tonight = '2027-03-09T03:00:00.000Z'; // 22:00 local, in twelve hours
    const emergency = await book(b, { serviceId: urgentId, startsAt: tonight, isEmergency: true });
    expect(emergency.json<Appointment>()).toMatchObject({ status: 'scheduled', isEmergency: true });
    const ordinary = await book(b, { startsAt: '2027-03-10T03:00:00.000Z', isEmergency: true });
    expect(ordinary.json<Appointment>().policyReasons).toEqual(['outside_hours']);
  });

  it('moves and cancels a visit, freeing the time', async () => {
    const b = await business();
    const appointment = (await book(b)).json<Appointment>();
    const blocker = (await book(b, { startsAt: '2027-03-15T15:00:00.000Z' })).json<Appointment>();

    const time = `/appointments/${appointment.id}/time`;
    expect((await send('PUT', b, time, { startsAt: blocker.startsAt })).statusCode).toBe(409);
    // Half an hour later overlaps only its own old time, which does not count.
    const moved = await send('PUT', b, time, { startsAt: '2027-03-15T13:30:00.000Z' });
    expect(moved.json<Appointment>()).toMatchObject({
      status: 'scheduled',
      startsAt: '2027-03-15T13:30:00.000Z',
      endsAt: '2027-03-15T14:30:00.000Z',
    });

    const cancel = `/appointments/${appointment.id}/cancel`;
    expect((await send('POST', b, cancel, { reason: '' })).statusCode).toBe(400);
    const cancelled = await send('POST', b, cancel, { reason: 'Customer asked' });
    expect(cancelled.json<Appointment>()).toMatchObject({
      status: 'cancelled',
      cancelReason: 'Customer asked',
    });
    expect((await send('PUT', b, time, { startsAt: NEXT_MONDAY_9 })).statusCode).toBe(422);
    expect((await book(b, { startsAt: '2027-03-15T13:30:00.000Z' })).statusCode).toBe(201);
    expect(await auditActions({ tenantId: b.tenantId })).toEqual(
      expect.arrayContaining(['appointment.changed', 'appointment.cancelled']),
    );
  });
});

describe('who may see and do what', () => {
  it('shows a technician only their own visits, and lets them close those', async () => {
    const b = await business();
    const other = await addMember(t, b, 'technician');
    await send('PUT', b, `/members/${other.membershipId}/skills`, { serviceIds: [b.serviceId] });
    const mine = (
      await book(b, { technicianMembershipId: b.technician.membershipId })
    ).json<Appointment>();
    const theirs = (
      await book(b, { technicianMembershipId: other.membershipId })
    ).json<Appointment>();

    expect((await listed(b, 'from=2027-03-15', b.technician)).map((item) => item.id)).toEqual([
      mine.id,
    ]);
    // Asking for a colleague's visits changes nothing.
    expect(
      (await listed(b, `from=2027-03-15&technicianId=${other.membershipId}`, b.technician)).map(
        (item) => item.id,
      ),
    ).toEqual([mine.id]);
    expect((await get(b, `/appointments/${mine.id}`, b.technician)).statusCode).toBe(200);
    expect((await get(b, `/appointments/${theirs.id}`, b.technician)).statusCode).toBe(404);
    expect((await book(b, {}, b.technician)).statusCode).toBe(403);
    expect(
      (await send('POST', b, `/appointments/${mine.id}/cancel`, { reason: 'x' }, b.technician))
        .statusCode,
    ).toBe(403);
    expect((await get(b, '/appointments/slots?from=2027-03-15', b.technician)).statusCode).toBe(
      403,
    );

    const outcome = (id: string, body: unknown, as: Actor) =>
      send('POST', b, `/appointments/${id}/outcome`, body, as);
    // Not before the visit has started.
    expect((await outcome(mine.id, { outcome: 'completed' }, b.technician)).statusCode).toBe(422);
    fixedNow = new Date('2027-03-15T14:30:00Z');
    expect((await outcome(theirs.id, { outcome: 'completed' }, b.technician)).statusCode).toBe(404);
    const done = await outcome(mine.id, { outcome: 'completed' }, b.technician);
    expect(done.json<Appointment>().status).toBe('completed');
    const missed = await outcome(theirs.id, { outcome: 'no_show' }, b);
    expect(missed.json<Appointment>().status).toBe('no_show');
    expect((await outcome(theirs.id, { outcome: 'completed' }, b)).statusCode).toBe(422);
    expect(await listed(b, 'from=2027-03-15&status=no_show')).toHaveLength(1);
  });

  it('is closed to other businesses and to roles without access', async () => {
    const b = await business();
    const other = await business();
    const analyst = await addMember(t, b, 'analyst');
    const appointment = (await book(b)).json<Appointment>();

    expect(await listed(other, 'from=2027-03-15')).toHaveLength(0);
    for (const [method, path, body] of [
      ['GET', `/appointments/${appointment.id}`, undefined],
      ['PUT', `/appointments/${appointment.id}/time`, { startsAt: '2027-03-16T13:00:00.000Z' }],
      ['POST', `/appointments/${appointment.id}/cancel`, { reason: 'x' }],
      ['POST', `/appointments/${appointment.id}/outcome`, { outcome: 'no_show' }],
      ['POST', `/appointments/${appointment.id}/calendar-retry`, undefined],
    ] as const) {
      const response =
        method === 'GET' ? await get(other, path) : await send(method, other, path, body);
      expect(response.statusCode, path).toBe(404);
    }
    // A lead, service or technician of another business cannot be used in a booking.
    expect((await book(other, { leadId: (await lead(b)).id })).statusCode).toBe(404);
    expect((await book(other, { serviceId: b.serviceId })).statusCode).toBe(404);
    expect(
      (await book(other, { technicianMembershipId: b.technician.membershipId })).statusCode,
    ).toBe(404);
    expect((await get(b, '/appointments?from=2027-03-15', other)).statusCode).toBe(404);

    expect((await get(b, '/appointments?from=2027-03-15', analyst)).statusCode).toBe(403);
    expect((await get(b, '/scheduling-settings', analyst)).statusCode).toBe(403);
    expect((await send('PUT', b, '/scheduling-settings', {}, b.technician)).statusCode).toBe(403);
    expect((await get(b, '/calendar-connection', b.technician)).statusCode).toBe(403);
    expect((await call(t, 'GET', `${api(b)}/appointments?from=2027-03-15`)).statusCode).toBe(401);
    expect(
      (await get(b, `/appointments/${appointment.id}`)).json<AppointmentDetail>().appointment
        .status,
    ).toBe('scheduled');
  });

  it('validates booking rules', async () => {
    const b = await business();
    expect((await get(b, '/scheduling-settings')).json()).toEqual({
      slotMinutes: 30,
      defaultDurationMinutes: 60,
      bufferMinutes: 0,
      minNoticeMinutes: 120,
      maxDaysAhead: 30,
      outOfPolicy: 'approval',
      reminderHoursBefore: [24],
    });
    for (const bad of [
      { slotMinutes: 20 },
      { bufferMinutes: -5 },
      { reminderHoursBefore: [24, 24] },
      { reminderHoursBefore: [1, 2, 3, 4] },
      { outOfPolicy: 'whatever' },
    ]) {
      expect((await send('PUT', b, '/scheduling-settings', bad)).statusCode).toBe(400);
    }
    expect(await auditActions({ tenantId: b.tenantId })).not.toContain(
      'scheduling.settings_changed',
    );
  });
});

describe('texts about a visit', () => {
  const withNumber = async (settings: Record<string, unknown> = {}) => {
    const b = await business(settings);
    const added = await send('POST', b, '/phone-numbers', {
      number: newPhone(),
      label: 'Main',
      forwardTo: newPhone(),
    });
    expect(added.statusCode).toBe(201);
    return b;
  };
  const sentTo = (phone: string) => t.sender.to(phone).map((message) => message.body);

  it('confirms in the business’s local time and reminds once, a day before', async () => {
    const b = await withNumber();
    const phone = newPhone();
    const customer = await lead(b, { phone });
    const appointment = (
      await book(b, { leadId: customer.id, remindersConsent: true })
    ).json<Appointment>();
    expect(await t.runJobs()).toEqual(['sent']);
    expect(sentTo(phone)).toEqual([
      `${b.name}: your appointment is booked for Monday, March 15 at 9:00 AM. Reply here if you need to change it.`,
    ]);
    // The reminder is waiting for its time.
    expect(t.pendingJobs.map((job) => job.name)).toEqual(['appointment.reminder']);
    expect(t.pendingJobs[0]!.startAfter?.toISOString()).toBe('2027-03-14T13:00:00.000Z');

    fixedNow = new Date('2027-03-14T13:00:30Z');
    expect(await t.runJobs()).toEqual(['sent', 'sent']);
    expect(sentTo(phone).at(-1)).toBe(
      `${b.name}: a reminder of your appointment on Monday, March 15 at 9:00 AM. Reply here if you need to change it.`,
    );
    // Run again by the queue: nothing more is sent.
    t.pendingJobs.push({
      name: 'appointment.reminder',
      data: {
        tenantId: b.tenantId,
        appointmentId: appointment.id,
        hoursBefore: 24,
        startsAt: appointment.startsAt,
      },
    });
    await t.runJobs();
    expect(sentTo(phone)).toHaveLength(2);
  });

  it('sends nothing without the customer’s agreement, and nothing after an opt-out', async () => {
    const b = await withNumber();
    const silent = newPhone();
    await book(b, { leadId: (await lead(b, { phone: silent })).id });
    expect(t.pendingJobs).toHaveLength(0);

    const optedOut = newPhone();
    const customer = await lead(b, { phone: optedOut });
    expect(
      (await send('POST', b, '/suppressions', { channel: 'sms', address: optedOut })).statusCode,
    ).toBe(201);
    await book(b, {
      leadId: customer.id,
      startsAt: '2027-03-16T13:00:00.000Z',
      remindersConsent: true,
    });
    fixedNow = new Date('2027-03-15T13:00:30Z');
    expect(await t.runJobs()).toEqual(['blocked']);
    expect(t.sender.sent).toHaveLength(0);
    const blocked = (await messagesOf(b.tenantId)).filter(
      (message) => message.purpose === 'appointment_reminder',
    );
    expect(blocked.map((message) => [message.status, message.blocked_reason])).toEqual([
      ['blocked', 'suppressed'],
      ['blocked', 'suppressed'],
    ]);
  });

  it('follows a moved visit and stops for a cancelled one', async () => {
    const b = await withNumber();
    const phone = newPhone();
    const appointment = (
      await book(b, { leadId: (await lead(b, { phone })).id, remindersConsent: true })
    ).json<Appointment>();
    await send('PUT', b, `/appointments/${appointment.id}/time`, {
      startsAt: '2027-03-16T13:00:00.000Z',
    });
    await t.runJobs();
    expect(sentTo(phone).at(-1)).toContain('has moved to Tuesday, March 16 at 9:00 AM');

    // The first reminder was planned for the old time: it is dropped. The new one is sent.
    fixedNow = new Date('2027-03-14T13:00:30Z');
    expect(await t.runJobs()).toEqual(['skipped']);
    fixedNow = new Date('2027-03-15T13:00:30Z');
    expect(await t.runJobs()).toEqual(['sent', 'sent']);

    const second = (
      await book(b, {
        leadId: (await lead(b, { phone: newPhone() })).id,
        startsAt: '2027-03-18T13:00:00.000Z',
        remindersConsent: true,
      })
    ).json<Appointment>();
    await send('POST', b, `/appointments/${second.id}/cancel`, { reason: 'Customer asked' });
    await t.runJobs();
    fixedNow = new Date('2027-03-17T13:00:30Z');
    expect(await t.runJobs()).toEqual(['skipped']);
  });
});

describe('an external calendar', () => {
  /** Connects the stand-in calendar the way a person would: start, then come back with a code. */
  async function connect(b: Actor, as: Actor = b) {
    const started = await send('POST', b, '/calendar-connection', undefined, as);
    expect(started.statusCode).toBe(200);
    const state = new URL(started.json<{ url: string }>().url).searchParams.get('state')!;
    const back = await call(
      t,
      'GET',
      `/api/v1/integrations/google/callback?state=${encodeURIComponent(state)}&code=abc`,
      { cookie: as.cookie },
    );
    return { state, back };
  }
  const connection = async (b: Actor) =>
    (await get(b, '/calendar-connection')).json<{
      available: boolean;
      connected: boolean;
      account: string | null;
      pending: number;
      failed: number;
    }>();

  it('connects once per link and stores the credential encrypted', async () => {
    const b = await business();
    expect(await connection(b)).toMatchObject({ available: true, connected: false });
    const { state, back } = await connect(b);
    expect(back.statusCode).toBe(302);
    expect(back.headers.location).toBe(
      `${t.config.WEB_ORIGIN}/t/${b.tenantId}/calendar?calendar=connected`,
    );
    expect(await connection(b)).toMatchObject({ connected: true, account: 'owner@example.test' });

    const stored = await withAdmin(async (admin) => {
      const result = await admin.query(
        'select encrypted_refresh_token, state_hash from calendar_connections where tenant_id = $1',
        [b.tenantId],
      );
      return result.rows[0] as { encrypted_refresh_token: string; state_hash: string | null };
    });
    expect(stored.encrypted_refresh_token).toMatch(/^v1:/);
    expect(stored.encrypted_refresh_token).not.toContain('refresh-abc');
    expect(stored.state_hash).toBeNull();
    expect(await auditActions({ tenantId: b.tenantId })).toContain('calendar.connected');

    // The same link again does nothing, and a second connection needs a disconnect first.
    const replay = await call(
      t,
      'GET',
      `/api/v1/integrations/google/callback?state=${encodeURIComponent(state)}&code=abc`,
      { cookie: b.cookie },
    );
    expect(replay.headers.location).toContain('calendar=failed');
    expect((await send('POST', b, '/calendar-connection')).statusCode).toBe(422);
    expect((await send('DELETE', b, '/calendar-connection')).statusCode).toBe(200);
    expect(await connection(b)).toMatchObject({ connected: false });
  });

  it('cannot be connected by someone else, from another business, or without a session', async () => {
    const b = await business();
    const other = await business();
    const dispatcher = await addMember(t, b, 'dispatcher');
    expect((await send('POST', b, '/calendar-connection', undefined, dispatcher)).statusCode).toBe(
      403,
    );

    const started = await send('POST', b, '/calendar-connection');
    const state = new URL(started.json<{ url: string }>().url).searchParams.get('state')!;
    const callback = (cookie: string | undefined, query: string) =>
      call(t, 'GET', `/api/v1/integrations/google/callback?${query}`, { cookie });
    const good = `state=${encodeURIComponent(state)}&code=abc`;

    expect((await callback(undefined, good)).statusCode).toBe(401);
    // A member of another business: this business does not exist for them.
    expect((await callback(other.cookie, good)).headers.location).toContain('calendar=failed');
    expect((await callback(dispatcher.cookie, good)).headers.location).toContain(
      'calendar=refused',
    );
    // The other business's own id with this business's one-time value.
    const forged = `${other.tenantId}.${state.split('.')[1]}`;
    expect(
      (await callback(other.cookie, `state=${encodeURIComponent(forged)}&code=abc`)).headers
        .location,
    ).toContain('calendar=failed');
    expect(
      (await callback(b.cookie, `state=${encodeURIComponent(state)}&error=access_denied`)).headers
        .location,
    ).toContain('calendar=cancelled');
    expect((await callback(b.cookie, 'state=nonsense&code=abc')).headers.location).toBe(
      `${t.config.WEB_ORIGIN}/`,
    );
    expect(await connection(b)).toMatchObject({ connected: false });
    expect(await connection(other)).toMatchObject({ connected: false });

    // The owner's own link still works after all of that, until it expires.
    fixedNow = new Date(MONDAY_MORNING.getTime() + 11 * 60_000);
    expect((await callback(b.cookie, good)).headers.location).toContain('calendar=failed');
  });

  it('writes, changes and removes the entry for an appointment', async () => {
    const b = await business();
    await connect(b);
    const appointment = (await book(b, { address: '12 Main Street' })).json<Appointment>();
    expect(appointment.syncStatus).toBe('pending');
    expect(await t.runJobs()).toEqual(['synced']);
    expect(await syncStatusOf(b, appointment.id)).toBe('synced');
    const [[eventId, event] = ['', null]] = [...t.calendar.events.entries()];
    expect(event).toMatchObject({
      title: 'Boiler service: Casey Customer',
      location: '12 Main Street, 10001',
    });
    // Nothing about the customer beyond their name leaves for the calendar.
    expect(JSON.stringify(event)).not.toMatch(/\+1212|banging/);

    await send('PUT', b, `/appointments/${appointment.id}/time`, {
      startsAt: '2027-03-15T15:00:00.000Z',
    });
    await t.runJobs();
    expect([...t.calendar.events.keys()]).toEqual([eventId]);
    expect(t.calendar.events.get(eventId)!.startsAt.toISOString()).toBe('2027-03-15T15:00:00.000Z');

    await send('POST', b, `/appointments/${appointment.id}/cancel`, { reason: 'Customer asked' });
    expect(await t.runJobs()).toEqual(['removed']);
    expect(t.calendar.events.size).toBe(0);
  });

  it('copies visits booked before the calendar was connected', async () => {
    const b = await business();
    const appointment = (await book(b)).json<Appointment>();
    const cancelled = (await book(b, { startsAt: '2027-03-15T18:00:00.000Z' })).json<Appointment>();
    await send('POST', b, `/appointments/${cancelled.id}/cancel`, { reason: 'Customer asked' });
    await t.runJobs();
    expect(t.calendar.events.size).toBe(0);
    expect(await syncStatusOf(b, appointment.id)).toBe('not_needed');

    await connect(b);
    expect(await t.runJobs()).toEqual(['synced']);
    expect(t.calendar.events.size).toBe(1);
    expect(await syncStatusOf(b, appointment.id)).toBe('synced');
  });

  it('keeps the appointment when the calendar fails, and tries again', async () => {
    const b = await business();
    await connect(b);
    const appointment = (await book(b)).json<Appointment>();

    // A failure that may pass: the task fails so the queue retries it. Nothing is lost.
    t.calendar.failures.push(new CalendarError('down', { retryable: true }));
    const [job] = t.pendingJobs;
    await expect(t.runJobs()).rejects.toThrow('down');
    expect(
      (await get(b, `/appointments/${appointment.id}`)).json<AppointmentDetail>().appointment,
    ).toMatchObject({
      status: 'scheduled',
      syncStatus: 'pending',
    });
    expect(await connection(b)).toMatchObject({ pending: 1, failed: 0 });
    t.pendingJobs.push(job!);
    expect(await t.runJobs()).toEqual(['synced']);
    expect(t.calendar.events.size).toBe(1);

    // A failure that will not pass: marked for a person, who can ask for another try.
    const second = (await book(b, { startsAt: '2027-03-16T13:00:00.000Z' })).json<Appointment>();
    t.calendar.failures.push(new CalendarError('revoked', { retryable: false }));
    expect(await t.runJobs()).toEqual(['failed']);
    expect(await syncStatusOf(b, second.id)).toBe('failed');
    expect(await connection(b)).toMatchObject({ pending: 0, failed: 1 });
    expect(
      (await send('POST', b, `/appointments/${appointment.id}/calendar-retry`)).statusCode,
    ).toBe(404);
    expect((await send('POST', b, `/appointments/${second.id}/calendar-retry`)).statusCode).toBe(
      200,
    );
    expect(await t.runJobs()).toEqual(['synced']);
    expect(t.calendar.events.size).toBe(2);
  });
});
