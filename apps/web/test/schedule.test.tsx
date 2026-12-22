import type { MeResponse, TenantRole } from '@quotering/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { formatTime, formatVisit, todayLocal } from '../src/lib/schedule';
import { describeEvent } from '../src/pages/leads/LeadDetailPage';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const APPOINTMENT = '01930000-0000-7000-8000-0000000000a1';
const LEAD = '01930000-0000-7000-8000-0000000000a2';
const CONTACT = '01930000-0000-7000-8000-0000000000a3';
const SERVICE = '01930000-0000-7000-8000-0000000000a4';
const TECH = '01930000-0000-7000-8000-0000000000a5';
const OTHER_TECH = '01930000-0000-7000-8000-0000000000a6';
const ISO = '2026-12-01T10:00:00.000Z';
const ZONE = 'America/New_York';
const BASE = `/api/v1/t/${TENANT}`;
const UTM = { source: null, medium: null, campaign: null, term: null, content: null };
/** Far enough ahead that the visit has not started whenever the tests run. */
const FUTURE = '2099-06-01T14:00:00.000Z';
const PAST = '2026-01-05T15:00:00.000Z';
const NINE = '2099-06-01T13:00:00.000Z';
const HALF_PAST_TWO = '2099-06-01T18:30:00.000Z';

function meAs(role: TenantRole): MeResponse {
  return {
    user: {
      id: USER,
      email: 'olivia@example.test',
      name: 'Olivia Owner',
      emailVerified: true,
      isPlatformAdmin: false,
    },
    memberships: [
      {
        tenantId: TENANT,
        tenantName: 'Acme Plumbing',
        tenantSlug: 'acme-plumbing',
        tenantStatus: 'active',
        role,
      },
    ],
  };
}

const anAppointment = (overrides: Record<string, unknown> = {}) => ({
  id: APPOINTMENT,
  status: 'scheduled',
  leadId: LEAD,
  contactId: CONTACT,
  contactName: 'Casey Customer',
  serviceId: SERVICE,
  serviceName: 'Leak repair',
  technicianMembershipId: TECH,
  technicianName: 'Terry Technician',
  startsAt: FUTURE,
  endsAt: '2099-06-01T15:00:00.000Z',
  timeZone: ZONE,
  address: '1 Main Street',
  postalCode: '10001',
  notes: 'Gate code 4411',
  isEmergency: false,
  policyReasons: [],
  syncStatus: 'not_needed',
  cancelReason: null,
  createdAt: ISO,
  ...overrides,
});
const aDetail = (overrides: Record<string, unknown> = {}) => ({
  appointment: anAppointment(overrides),
  brief: {
    phone: '+14155550101',
    email: null,
    request: 'Kitchen tap is leaking.',
    summary: null,
    answers: [{ question: 'Is water leaking right now?', answer: 'Yes' }],
  },
  visitNotes: [],
});
const slots = (overrides: Record<string, unknown> = {}) => ({
  timeZone: ZONE,
  durationMinutes: 60,
  slots: [
    { startsAt: NINE, endsAt: '2099-06-01T14:00:00.000Z', technicianIds: [TECH, OTHER_TECH] },
    {
      startsAt: HALF_PAST_TWO,
      endsAt: '2099-06-01T19:30:00.000Z',
      technicianIds: [OTHER_TECH],
    },
  ],
  technicians: [
    { membershipId: TECH, name: 'Terry Technician' },
    { membershipId: OTHER_TECH, name: 'Sam Second' },
  ],
  ...overrides,
});
const leadDetail = (status = 'qualified') => ({
  lead: {
    id: LEAD,
    contactId: CONTACT,
    contactName: 'Casey Customer',
    status,
    source: 'web_form',
    serviceId: SERVICE,
    serviceName: 'Leak repair',
    message: 'Kitchen tap is leaking.',
    postalCode: '10001',
    inServiceArea: true,
    assignedMembershipId: null,
    assignedName: null,
    lostReason: null,
    referredBy: null,
    utm: UTM,
    referrer: null,
    landingPage: null,
    isTest: false,
    createdAt: ISO,
    updatedAt: ISO,
  },
  contact: {
    id: CONTACT,
    name: 'Casey Customer',
    phones: ['+14155550101'],
    emails: [],
    consents: [{ purpose: 'contact', granted: true, source: 'web_form', recordedAt: ISO }],
    createdAt: ISO,
  },
  timeline: [],
  otherLeads: [],
  duplicates: [],
});
const services = {
  items: [
    {
      id: SERVICE,
      key: 'leak-repair',
      name: 'Leak repair',
      category: 'Repairs',
      description: null,
      durationMinutes: 60,
      emergencyEligible: true,
      active: true,
      templateKey: 'plumbing',
      sortOrder: 0,
      questions: [],
    },
  ],
};
const rules = (overrides: Record<string, unknown> = {}) => ({
  slotMinutes: 30,
  defaultDurationMinutes: 60,
  bufferMinutes: 15,
  minNoticeMinutes: 120,
  maxDaysAhead: 30,
  outOfPolicy: 'approval',
  reminderHoursBefore: [24],
  ...overrides,
});
const connection = (overrides: Record<string, unknown> = {}) => ({
  available: true,
  connected: false,
  provider: null,
  account: null,
  connectedAt: null,
  pending: 0,
  failed: 0,
  ...overrides,
});
const refusal = (status: number, code: string, message: string) => ({
  status,
  body: { error: { code, message, requestId: 'r1' } },
});

describe('times and wording', () => {
  it('shows a visit on the business clock, whatever zone the device is in', () => {
    // 14:00 UTC on 1 June is 10:00 in New York (summer time) and 23:00 in Tokyo.
    expect(formatTime('2026-06-01T14:00:00.000Z', 'America/New_York')).toBe('10:00 AM');
    expect(formatTime('2026-06-01T14:00:00.000Z', 'Asia/Tokyo')).toBe('11:00 PM');
    // The same wall-clock hour after clocks go back is an hour later in UTC.
    expect(formatTime('2026-12-01T15:00:00.000Z', 'America/New_York')).toBe('10:00 AM');
    expect(formatVisit('2026-06-01T14:00:00.000Z', 'America/New_York')).toBe(
      'Mon, Jun 1, 10:00 AM',
    );
  });

  it('writes today as a local date', () => {
    expect(todayLocal(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
    expect(todayLocal(new Date(2026, 10, 30, 0, 1))).toBe('2026-11-30');
  });

  it('describes visits on a lead timeline', () => {
    const event = (type: string, data: Record<string, unknown> = {}) =>
      ({ id: LEAD, leadId: LEAD, type, actorName: null, data, createdAt: ISO }) as never;
    expect(describeEvent(event('appointment_booked'))).toBe('Appointment booked');
    expect(describeEvent(event('appointment_booked', { pending: true }))).toBe(
      'Appointment requested, waiting for approval',
    );
    expect(describeEvent(event('appointment_changed'))).toBe('Appointment moved');
    expect(describeEvent(event('appointment_cancelled'))).toBe('Appointment cancelled');
    expect(describeEvent(event('appointment_completed'))).toBe('Visit completed');
    expect(describeEvent(event('appointment_no_show'))).toBe(
      'Customer was not there for the visit',
    );
  });
});

describe('calendar page', () => {
  const routes = (role: TenantRole = 'owner', items: unknown[] = [anAppointment()]) => ({
    '/api/v1/auth/me': { body: meAs(role) },
    [`${BASE}/appointments`]: { body: { items } },
  });
  const lastQuery = (api: ReturnType<typeof mockApi>) =>
    api.calls.filter((call) => call.path === `${BASE}/appointments`).at(-1)?.query;

  it('lists the week of visits with status, emergency and calendar problems', async () => {
    const api = mockApi(
      routes('owner', [
        anAppointment(),
        anAppointment({
          id: '01930000-0000-7000-8000-0000000000b1',
          contactName: 'Pat Pending',
          status: 'pending_approval',
          technicianMembershipId: null,
          technicianName: null,
          isEmergency: true,
          syncStatus: 'failed',
        }),
      ]),
    );
    const { container } = renderApp(`/t/${TENANT}/calendar?from=2099-06-01`);
    const main = within(await screen.findByRole('main'));
    const first = (await main.findByText('Casey Customer')).closest('tr') as HTMLElement;
    expect(within(first).getByRole('link', { name: 'Mon, Jun 1, 10:00 AM' })).toHaveAttribute(
      'href',
      `/t/${TENANT}/calendar/${APPOINTMENT}`,
    );
    expect(within(first).getByText('Terry Technician')).toBeInTheDocument();
    expect(within(first).getByText('Scheduled')).toBeInTheDocument();
    const second = main.getByText('Pat Pending').closest('tr') as HTMLElement;
    expect(within(second).getByText('Not chosen yet')).toBeInTheDocument();
    expect(within(second).getByText('Emergency')).toBeInTheDocument();
    // Two badges for the status and the emergency, and a third for the calendar problem.
    expect(second.querySelectorAll('td:last-child span > *')).toHaveLength(3);
    expect(first.querySelectorAll('td:last-child span > *')).toHaveLength(1);
    expect(lastQuery(api)).toBe('from=2099-06-01&days=7');
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('asks the server for another week and for one status', async () => {
    const api = mockApi(routes());
    renderApp(`/t/${TENANT}/calendar?from=2099-06-01`);
    const main = within(await screen.findByRole('main'));
    await main.findByText('Casey Customer');
    await userEvent.click(main.getByRole('button', { name: 'Later week' }));
    await waitFor(() => expect(lastQuery(api)).toBe('from=2099-06-08&days=7'));
    await userEvent.selectOptions(main.getByLabelText('Show'), 'cancelled');
    await waitFor(() => expect(lastQuery(api)).toBe('from=2099-06-08&days=7&status=cancelled'));
  });

  it('ignores a malformed date or status in the address', async () => {
    const api = mockApi(routes('owner', []));
    renderApp(`/t/${TENANT}/calendar?from=not-a-date&status=nonsense`);
    expect(await screen.findByText('No visits in this week')).toBeInTheDocument();
    expect(lastQuery(api)).toBe(`from=${todayLocal()}&days=7`);
  });

  it('tells a technician the list is theirs, and says how connecting a calendar went', async () => {
    mockApi(routes('technician', []));
    const first = renderApp(`/t/${TENANT}/calendar`);
    expect(await screen.findByText('The visits assigned to you.')).toBeInTheDocument();
    expect(await screen.findByText('Visits assigned to you will appear here.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Book a visit from a lead' })).toBeNull();
    first.unmount();

    mockApi(routes('owner', []));
    renderApp(`/t/${TENANT}/calendar?calendar=connected`);
    expect(await screen.findByText('Google Calendar is connected.')).toBeInTheDocument();
  });

  it('is closed to a role without access', async () => {
    const api = mockApi(routes('analyst'));
    renderApp(`/t/${TENANT}/calendar`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(api.calls.some((call) => call.path === `${BASE}/appointments`)).toBe(false);
  });
});

describe('booking a visit', () => {
  const routes = (extra: Record<string, unknown> = {}) =>
    ({
      '/api/v1/auth/me': { body: meAs('dispatcher') },
      [`${BASE}/leads/${LEAD}`]: { body: leadDetail() },
      [`${BASE}/services`]: { body: services },
      [`${BASE}/appointments/slots`]: { body: slots() },
      ...extra,
    }) as Parameters<typeof mockApi>[0];
  const posts = (api: ReturnType<typeof mockApi>) =>
    api.calls.filter((call) => call.method === 'POST');

  it('offers the free times the server gives and books the chosen one once', async () => {
    const api = mockApi(
      routes({
        [`POST ${BASE}/appointments`]: { status: 201, body: anAppointment() },
        [`${BASE}/appointments/${APPOINTMENT}`]: { body: aDetail() },
      }),
    );
    const { container } = renderApp(`/t/${TENANT}/calendar/book?leadId=${LEAD}`);
    const main = within(await screen.findByRole('main'));
    expect(
      await main.findByRole('heading', { level: 1, name: 'Book a visit for Casey Customer' }),
    ).toBeInTheDocument();
    // The lead's service is chosen already, and its postal code is filled in.
    expect(main.getByLabelText('Service')).toHaveValue(SERVICE);
    expect(main.getByLabelText('Postal code')).toHaveValue('10001');
    expect(await main.findByRole('option', { name: '9:00 AM' })).toBeInTheDocument();
    expect(main.getByRole('option', { name: '2:30 PM' })).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);

    // Choosing a person leaves only the times that person is free.
    await userEvent.selectOptions(main.getByLabelText('Who goes'), TECH);
    expect(main.queryByRole('option', { name: '2:30 PM' })).toBeNull();
    await userEvent.selectOptions(main.getByLabelText(/Start time/), NINE);
    await userEvent.type(main.getByLabelText('Address'), '1 Main Street');
    await userEvent.click(main.getByLabelText(/agreed to text messages/));
    await userEvent.click(main.getByRole('button', { name: 'Book visit' }));

    // Booking opens the new visit.
    expect(await screen.findByText('Gate code 4411')).toBeInTheDocument();
    expect(posts(api)).toHaveLength(1);
    expect(posts(api)[0]?.body).toMatchObject({
      leadId: LEAD,
      serviceId: SERVICE,
      startsAt: NINE,
      technicianMembershipId: TECH,
      address: '1 Main Street',
      postalCode: '10001',
      notes: null,
      isEmergency: false,
      remindersConsent: true,
    });
    expect((posts(api)[0]?.body as { idempotencyKey: string }).idempotencyKey).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(api.calls.find((call) => call.path.endsWith('/slots'))?.query).toContain(
      `serviceId=${SERVICE}`,
    );
  });

  it('asks for a time before sending anything, and shows a refusal from the server', async () => {
    const api = mockApi(
      routes({
        [`POST ${BASE}/appointments`]: refusal(
          409,
          'conflict',
          'That time was just taken. Choose another.',
        ),
      }),
    );
    renderApp(`/t/${TENANT}/calendar/book?leadId=${LEAD}`);
    const main = within(await screen.findByRole('main'));
    await main.findByRole('option', { name: '9:00 AM' });
    await userEvent.click(main.getByRole('button', { name: 'Book visit' }));
    expect(await main.findByText('Choose a day and a start time.')).toBeInTheDocument();
    expect(posts(api)).toHaveLength(0);

    await userEvent.selectOptions(main.getByLabelText(/Start time/), NINE);
    await userEvent.click(main.getByRole('button', { name: 'Book visit' }));
    expect(await main.findByText('That time was just taken. Choose another.')).toBeInTheDocument();
  });

  it('reads a typed time on the business clock, not the clock of the device', async () => {
    const held = { status: 'pending_approval', policyReasons: ['outside_hours'] };
    const api = mockApi(
      routes({
        [`POST ${BASE}/appointments`]: { status: 201, body: anAppointment(held) },
        [`${BASE}/appointments/${APPOINTMENT}`]: { body: aDetail(held) },
      }),
    );
    renderApp(`/t/${TENANT}/calendar/book?leadId=${LEAD}`);
    const main = within(await screen.findByRole('main'));
    await main.findByRole('option', { name: 'Another time' });
    const day = main.getByLabelText(/^Day/);
    await userEvent.clear(day);
    await userEvent.type(day, '2099-06-02');
    await main.findByRole('option', { name: 'Another time' });
    await userEvent.selectOptions(main.getByLabelText(/Start time/), 'other');
    await userEvent.type(main.getByLabelText(/^Time/), '21:15');
    await userEvent.click(main.getByRole('button', { name: 'Book visit' }));
    await waitFor(() => expect(posts(api)).toHaveLength(1));
    // 21:15 in New York in June is 01:15 UTC the next day.
    expect(posts(api)[0]?.body).toMatchObject({
      startsAt: '2099-06-03T01:15:00.000Z',
      technicianMembershipId: null,
    });
    expect(
      await screen.findByRole('heading', { name: 'Approve this request' }),
    ).toBeInTheDocument();
  });

  it('says so when the business has no time zone or hours yet', async () => {
    mockApi(
      routes({ [`${BASE}/appointments/slots`]: { body: slots({ timeZone: null, slots: [] }) } }),
    );
    renderApp(`/t/${TENANT}/calendar/book?leadId=${LEAD}`);
    expect(
      await screen.findByText(/Set the business time zone and opening hours/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Another time' })).toBeNull();
  });

  it('starts from a lead, and is closed to a technician', async () => {
    mockApi({ '/api/v1/auth/me': { body: meAs('dispatcher') } });
    const first = renderApp(`/t/${TENANT}/calendar/book`);
    expect(await screen.findByText('Start from a lead')).toBeInTheDocument();
    first.unmount();

    const api = mockApi({ '/api/v1/auth/me': { body: meAs('technician') } });
    renderApp(`/t/${TENANT}/calendar/book?leadId=${LEAD}`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(api.calls.map((call) => call.path)).toEqual(['/api/v1/auth/me']);
  });

  it('is reached from the lead, except for a lost lead', async () => {
    const leadRoutes = (status: string) => ({
      '/api/v1/auth/me': { body: meAs('dispatcher') },
      [`${BASE}/leads/${LEAD}`]: { body: leadDetail(status) },
      [`${BASE}/members`]: { body: { items: [] } },
    });
    mockApi(leadRoutes('qualified'));
    const first = renderApp(`/t/${TENANT}/leads/${LEAD}`);
    expect(await screen.findByRole('link', { name: 'Book a visit' })).toHaveAttribute(
      'href',
      `/t/${TENANT}/calendar/book?leadId=${LEAD}`,
    );
    first.unmount();

    mockApi(leadRoutes('lost'));
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    await screen.findByText('Agreed to be contacted');
    expect(screen.queryByRole('link', { name: 'Book a visit' })).toBeNull();
  });
});

describe('one visit', () => {
  const path = `${BASE}/appointments/${APPOINTMENT}`;
  const routes = (
    role: TenantRole,
    overrides: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) =>
    ({
      '/api/v1/auth/me': { body: meAs(role) },
      [path]: { body: aDetail(overrides) },
      ...extra,
    }) as Parameters<typeof mockApi>[0];

  it('gives the technician the brief, and lets them close a visit that has started', async () => {
    const api = mockApi(
      routes(
        'technician',
        { startsAt: PAST, endsAt: '2026-01-05T16:00:00.000Z' },
        { [`POST ${path}/outcome`]: { body: anAppointment({ status: 'completed' }) } },
      ),
    );
    const { container } = renderApp(`/t/${TENANT}/calendar/${APPOINTMENT}`);
    const main = within(await screen.findByRole('main'));
    expect(
      await main.findByRole('heading', { level: 1, name: 'Leak repair: Casey Customer' }),
    ).toBeInTheDocument();
    expect(main.getByText('1 Main Street, 10001')).toBeInTheDocument();
    expect(main.getByText('+14155550101')).toBeInTheDocument();
    expect(main.getByText('Kitchen tap is leaking.')).toBeInTheDocument();
    expect(main.getByText('Is water leaking right now?')).toBeInTheDocument();
    // A technician cannot move, cancel or approve, and has no way into the lead.
    expect(main.queryByRole('button', { name: 'Move to another time' })).toBeNull();
    expect(main.queryByRole('button', { name: 'Cancel visit' })).toBeNull();
    expect(main.queryByRole('link', { name: 'Open the lead' })).toBeNull();
    expect(await accessibilityViolations(container)).toEqual([]);

    await userEvent.click(main.getByRole('button', { name: 'Visit completed' }));
    await waitFor(() => {
      expect(api.calls.find((call) => call.method === 'POST')?.body).toEqual({
        outcome: 'completed',
      });
    });
  });

  it('does not offer an outcome before the visit starts', async () => {
    mockApi(routes('dispatcher'));
    renderApp(`/t/${TENANT}/calendar/${APPOINTMENT}`);
    const main = within(await screen.findByRole('main'));
    await main.findByRole('button', { name: 'Move to another time' });
    expect(main.queryByRole('button', { name: 'Visit completed' })).toBeNull();
    expect(main.getByRole('link', { name: 'Open the lead' })).toHaveAttribute(
      'href',
      `/t/${TENANT}/leads/${LEAD}`,
    );
  });

  it('needs a reason to cancel, and sends it', async () => {
    const api = mockApi(
      routes(
        'dispatcher',
        {},
        {
          [`POST ${path}/cancel`]: {
            body: anAppointment({ status: 'cancelled', cancelReason: 'Customer asked' }),
          },
        },
      ),
    );
    renderApp(`/t/${TENANT}/calendar/${APPOINTMENT}`);
    const main = within(await screen.findByRole('main'));
    const cancel = await main.findByRole('button', { name: 'Cancel visit' });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    await userEvent.type(main.getByLabelText(/Reason for cancelling/), '  Customer asked ');
    await userEvent.click(cancel);
    await waitFor(() => {
      expect(api.calls.find((call) => call.path === `${path}/cancel`)?.body).toEqual({
        reason: 'Customer asked',
      });
    });
  });

  it('moves a visit to a free time', async () => {
    const api = mockApi(
      routes(
        'dispatcher',
        {},
        {
          [`${BASE}/appointments/slots`]: { body: slots() },
          [`PUT ${path}/time`]: { body: anAppointment({ startsAt: HALF_PAST_TWO }) },
        },
      ),
    );
    renderApp(`/t/${TENANT}/calendar/${APPOINTMENT}`);
    const main = within(await screen.findByRole('main'));
    await userEvent.click(await main.findByRole('button', { name: 'Move to another time' }));
    const save = main.getByRole('button', { name: 'Save new time' });
    expect(save).toHaveAttribute('aria-disabled', 'true');
    await main.findByRole('option', { name: '2:30 PM' });
    // The picker opens on the visit's own day.
    expect(main.getByLabelText(/^Day/)).toHaveValue('2099-06-01');
    await userEvent.selectOptions(main.getByLabelText(/Start time/), HALF_PAST_TWO);
    await userEvent.click(save);
    await waitFor(() => {
      expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({
        startsAt: HALF_PAST_TWO,
        technicianMembershipId: null,
      });
    });
  });

  it('explains a request held for approval and sends who goes when it is approved', async () => {
    const held = {
      status: 'pending_approval',
      policyReasons: ['outside_hours'],
      technicianMembershipId: null,
      technicianName: null,
    };
    const api = mockApi(
      routes('admin', held, {
        [`${BASE}/appointments/slots`]: { body: slots() },
        [`POST ${path}/approve`]: { body: anAppointment() },
      }),
    );
    renderApp(`/t/${TENANT}/calendar/${APPOINTMENT}`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findAllByText('Waiting for approval')).toHaveLength(2);
    expect(main.getByText(/has been sent to the customer/)).toBeInTheDocument();
    await main.findByRole('option', { name: 'Sam Second' });
    await userEvent.selectOptions(main.getByLabelText('Who goes'), OTHER_TECH);
    await userEvent.click(main.getByRole('button', { name: 'Approve and schedule' }));
    await waitFor(() => {
      expect(api.calls.find((call) => call.path === `${path}/approve`)?.body).toEqual({
        technicianMembershipId: OTHER_TECH,
      });
    });
  });

  it('shows a calendar failure and lets the office try again', async () => {
    const api = mockApi(
      routes(
        'dispatcher',
        { syncStatus: 'failed' },
        { [`POST ${path}/calendar-retry`]: { body: { ok: true } } },
      ),
    );
    renderApp(`/t/${TENANT}/calendar/${APPOINTMENT}`);
    const main = within(await screen.findByRole('main'));
    expect(
      await main.findByText('This visit is not in the connected calendar'),
    ).toBeInTheDocument();
    expect(main.getByText(/The visit itself is saved/)).toBeInTheDocument();
    await userEvent.click(main.getByRole('button', { name: 'Try the calendar again' }));
    await waitFor(() => {
      expect(api.calls.some((call) => call.path === `${path}/calendar-retry`)).toBe(true);
    });
  });

  it('reports a visit that does not exist, or belongs to someone else, as not found', async () => {
    mockApi({
      '/api/v1/auth/me': { body: meAs('technician') },
      [path]: refusal(404, 'not_found', 'Not found'),
    });
    renderApp(`/t/${TENANT}/calendar/${APPOINTMENT}`);
    expect(await screen.findByText('This visit was not found')).toBeInTheDocument();
  });
});

describe('booking rules page', () => {
  const routes = (role: TenantRole = 'owner', link: Record<string, unknown> = {}) =>
    ({
      '/api/v1/auth/me': { body: meAs(role) },
      [`GET ${BASE}/scheduling-settings`]: { body: rules() },
      [`GET ${BASE}/calendar-connection`]: { body: connection(link) },
    }) as Parameters<typeof mockApi>[0];

  it('saves the rules in the units the server uses', async () => {
    const api = mockApi({
      ...routes(),
      [`PUT ${BASE}/scheduling-settings`]: (body) => ({ body }),
    });
    const { container } = renderApp(`/t/${TENANT}/booking-rules`);
    const main = within(await screen.findByRole('main'));
    const notice = await main.findByLabelText(/Shortest notice \(hours\)/);
    expect(notice).toHaveValue(2);
    expect(main.getByLabelText('The day before')).toBeChecked();
    expect(await accessibilityViolations(container)).toEqual([]);

    await userEvent.clear(notice);
    await userEvent.type(notice, '1.5');
    await userEvent.selectOptions(main.getByLabelText(/Offer start times every/), '15');
    await userEvent.selectOptions(
      main.getByLabelText(/A request outside these rules is/),
      'refuse',
    );
    await userEvent.click(main.getByLabelText('Two hours before'));
    await userEvent.click(main.getByRole('button', { name: 'Save booking rules' }));
    expect(await main.findByText('Saved.')).toBeInTheDocument();
    expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({
      slotMinutes: 15,
      defaultDurationMinutes: 60,
      bufferMinutes: 15,
      minNoticeMinutes: 90,
      maxDaysAhead: 30,
      outOfPolicy: 'refuse',
      reminderHoursBefore: [24, 2],
    });
  });

  it('lets a dispatcher read the rules but not change them or the calendar', async () => {
    mockApi(routes('dispatcher'));
    renderApp(`/t/${TENANT}/booking-rules`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByLabelText(/Shortest notice \(hours\)/)).toBeDisabled();
    expect(main.queryByRole('button', { name: 'Save booking rules' })).toBeNull();
    expect(main.queryByRole('button', { name: 'Connect Google Calendar' })).toBeNull();
  });

  it('says when Google Calendar is not set up on the server', async () => {
    mockApi(routes('owner', { available: false }));
    renderApp(`/t/${TENANT}/booking-rules`);
    expect(
      await screen.findByText(/Google Calendar is not set up on this server/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Google Calendar' })).toBeNull();
  });

  it('shows a connected calendar with what is waiting, and disconnects after confirming', async () => {
    const api = mockApi({
      ...routes('owner', {
        connected: true,
        provider: 'google',
        account: 'office@example.test',
        connectedAt: ISO,
        pending: 1,
        failed: 2,
      }),
      [`DELETE ${BASE}/calendar-connection`]: { body: { ok: true } },
    });
    const deletes = () => api.calls.filter((call) => call.method === 'DELETE');
    renderApp(`/t/${TENANT}/booking-rules`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText(/Connected as office@example.test/)).toBeInTheDocument();
    expect(main.getByText(/2 visits could not be written to the calendar/)).toBeInTheDocument();
    expect(main.getByText('1 visit is waiting to be written.')).toBeInTheDocument();
    await userEvent.click(main.getByRole('button', { name: 'Disconnect' }));
    // The first press only asks; nothing is sent until it is confirmed.
    expect(deletes()).toHaveLength(0);
    await userEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(deletes()).toHaveLength(1));
  });

  it('is closed to a technician', async () => {
    const api = mockApi(routes('technician'));
    renderApp(`/t/${TENANT}/booking-rules`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(api.calls.map((call) => call.path)).toEqual(['/api/v1/auth/me']);
  });
});
