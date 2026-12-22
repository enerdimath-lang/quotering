import type { MeResponse, TenantRole } from '@quotering/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { describeEvent } from '../src/pages/leads/LeadDetailPage';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const LEAD = '01930000-0000-7000-8000-0000000000d1';
const CONTACT = '01930000-0000-7000-8000-0000000000d2';
const OTHER_CONTACT = '01930000-0000-7000-8000-0000000000d3';
const DUPLICATE = '01930000-0000-7000-8000-0000000000d4';
const MEMBER = '01930000-0000-7000-8000-0000000000d5';
const ISO = '2026-12-01T10:00:00.000Z';
const BASE = `/api/v1/t/${TENANT}`;
const UTM = { source: null, medium: null, campaign: null, term: null, content: null };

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

const lead = (overrides: Record<string, unknown> = {}) => ({
  id: LEAD,
  contactId: CONTACT,
  contactName: 'Casey Customer',
  status: 'new',
  source: 'web_form',
  serviceId: null,
  serviceName: 'Leak repair',
  message: 'Kitchen tap is leaking.',
  postalCode: '94107',
  inServiceArea: true,
  assignedMembershipId: null,
  assignedName: null,
  lostReason: null,
  referredBy: null,
  utm: UTM,
  referrer: null,
  landingPage: null,
  isTest: true,
  createdAt: ISO,
  updatedAt: ISO,
  ...overrides,
});
const contact = (id: string, name: string, phone: string) => ({
  id,
  name,
  phones: [phone],
  emails: ['shared@example.test'],
  consents: [{ purpose: 'contact', granted: true, source: 'web_form', recordedAt: ISO }],
  createdAt: ISO,
});
const counts = (pendingDuplicates = 0) => ({
  byStatus: { new: 1, contacted: 0, qualified: 0, booked: 0, won: 0, lost: 0 },
  unassignedOpen: 1,
  pendingDuplicates,
});
const duplicate = {
  id: DUPLICATE,
  reason: 'same_email_different_phone',
  createdAt: ISO,
  contacts: [
    { ...contact(CONTACT, 'Casey Customer', '+14155550101'), leadCount: 1 },
    { ...contact(OTHER_CONTACT, 'K. Customer', '+14155550102'), leadCount: 2 },
  ],
};
const detail = (overrides: Record<string, unknown> = {}) => ({
  lead: lead(),
  contact: contact(CONTACT, 'Casey Customer', '+14155550101'),
  timeline: [
    {
      id: '01930000-0000-7000-8000-0000000000e1',
      leadId: LEAD,
      type: 'lead_created',
      actorName: null,
      data: { source: 'web_form' },
      createdAt: ISO,
    },
  ],
  otherLeads: [],
  duplicates: [],
  ...overrides,
});

describe('timeline wording', () => {
  const event = (type: string, data: Record<string, unknown>) =>
    ({ id: LEAD, leadId: LEAD, type, actorName: null, data, createdAt: ISO }) as never;

  it('describes each kind of event in plain words', () => {
    expect(describeEvent(event('lead_created', { source: 'referral' }))).toBe(
      'Request received: Referral',
    );
    expect(
      describeEvent(event('status_changed', { from: 'new', to: 'lost', lostReason: 'Too far' })),
    ).toBe('Status changed to Lost: Too far');
    expect(describeEvent(event('assigned', { to: 'Dana' }))).toBe('Assigned to Dana');
    expect(describeEvent(event('assigned', { to: null }))).toBe('Assignment removed');
    expect(describeEvent(event('contacts_merged', { mergedName: 'K. Customer' }))).toBe(
      'Merged with K. Customer',
    );
  });

  it('copes with data it does not expect', () => {
    expect(describeEvent(event('lead_created', { source: { nested: true } }))).toBe(
      'Request received: Request',
    );
    expect(describeEvent(event('note_added', {}))).toBe('');
  });
});

describe('lead list', () => {
  const routes = (role: TenantRole = 'owner') => ({
    '/api/v1/auth/me': { body: meAs(role) },
    [`${BASE}/leads`]: { body: { items: [lead()], nextCursor: null } },
    [`${BASE}/leads/counts`]: { body: counts() },
  });

  it('lists leads with their status and marks test leads', async () => {
    mockApi(routes());
    const { container } = renderApp(`/t/${TENANT}/leads`);
    const row = (await screen.findByRole('link', { name: 'Casey Customer' })).closest('tr');
    expect(within(row as HTMLElement).getByText('New')).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText('Test')).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText('Website form')).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText('Nobody yet')).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('sends the chosen filters to the server and can clear them', async () => {
    const api = mockApi(routes());
    renderApp(`/t/${TENANT}/leads`);
    await screen.findByRole('link', { name: 'Casey Customer' });
    await userEvent.type(screen.getByLabelText('Search'), 'casey');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'new');
    await userEvent.selectOptions(screen.getByLabelText('Assigned to'), 'unassigned');
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => {
      const last = api.calls.filter((call) => call.path === `${BASE}/leads`).at(-1);
      const query = new URLSearchParams(last?.query);
      expect(Object.fromEntries(query)).toEqual({
        status: 'new',
        assigned: 'unassigned',
        q: 'casey',
      });
    });
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => {
      expect(api.calls.filter((call) => call.path === `${BASE}/leads`).at(-1)?.query).toBe('');
    });
  });

  it('loads the next page with the cursor the server gave', async () => {
    let page = 0;
    const api = mockApi({
      ...routes(),
      [`${BASE}/leads`]: () => {
        page += 1;
        return page === 1
          ? { body: { items: [lead()], nextCursor: 'cursor-1' } }
          : {
              body: {
                items: [
                  lead({ id: '01930000-0000-7000-8000-0000000000d9', contactName: 'Second Page' }),
                ],
                nextCursor: null,
              },
            };
      },
    });
    renderApp(`/t/${TENANT}/leads`);
    await userEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByRole('link', { name: 'Second Page' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Casey Customer' })).toBeInTheDocument();
    expect(api.calls.filter((call) => call.path === `${BASE}/leads`).at(-1)?.query).toBe(
      'cursor=cursor-1',
    );
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
  });

  it('points to possible duplicates when there are some', async () => {
    mockApi({ ...routes(), [`${BASE}/leads/counts`]: { body: counts(2) } });
    renderApp(`/t/${TENANT}/leads`);
    expect(
      await screen.findByText(/2 pairs of customers may be the same person/),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('main')).getByRole('link', { name: 'Review duplicates' }),
    ).toHaveAttribute('href', `/t/${TENANT}/duplicates`);
  });

  it('adds a lead by hand and opens it', async () => {
    const api = mockApi({
      ...routes(),
      [`${BASE}/services`]: { body: { items: [] } },
      [`POST ${BASE}/leads`]: { status: 201, body: detail() },
      [`${BASE}/leads/${LEAD}`]: { body: detail() },
      [`${BASE}/members`]: { body: { items: [] } },
    });
    renderApp(`/t/${TENANT}/leads`);
    await userEvent.click(await screen.findByRole('button', { name: 'Add a lead' }));
    await userEvent.type(screen.getByLabelText('Customer name'), 'Morgan Caller');
    await userEvent.type(screen.getByLabelText('Phone'), '+1 415 555 0177');
    await userEvent.click(
      screen.getByLabelText('The customer agreed to be contacted about this request'),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save lead' }));

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Casey Customer' }),
    ).toBeInTheDocument();
    const sent = api.calls.find((call) => call.method === 'POST' && call.path === `${BASE}/leads`);
    expect(sent?.body).toMatchObject({
      name: 'Morgan Caller',
      phone: '+1 415 555 0177',
      source: 'phone',
      consent: true,
      serviceId: null,
    });
  });

  it('is not shown to a technician, and nothing is requested', async () => {
    const api = mockApi({ '/api/v1/auth/me': { body: meAs('technician') } });
    renderApp(`/t/${TENANT}/leads`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(api.calls.map((call) => call.path)).toEqual(['/api/v1/auth/me']);
  });
});

describe('lead detail', () => {
  const routes = (body = detail()) => ({
    '/api/v1/auth/me': { body: meAs('owner') },
    [`${BASE}/leads/${LEAD}`]: { body },
    [`${BASE}/members`]: {
      body: {
        items: [
          {
            id: MEMBER,
            userId: USER,
            name: 'Dana Dispatcher',
            email: 'dana@example.test',
            role: 'dispatcher',
            status: 'active',
            joinedAt: ISO,
          },
          {
            id: '01930000-0000-7000-8000-0000000000d6',
            userId: USER,
            name: 'Terry Tech',
            email: 'terry@example.test',
            role: 'technician',
            status: 'active',
            joinedAt: ISO,
          },
        ],
      },
    },
  });

  it('shows the request, the customer and the history', async () => {
    mockApi(routes());
    const { container } = renderApp(`/t/${TENANT}/leads/${LEAD}`);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Casey Customer' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Kitchen tap is leaking.')).toBeInTheDocument();
    expect(screen.getByText('+14155550101')).toBeInTheDocument();
    expect(screen.getByText('In service area')).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'History, newest first' })).getByText(
        'Request received: Website form',
      ),
    ).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('shows what the customer typed as text, never as markup', async () => {
    const hostile =
      '<img src=x onerror="window.hacked = true"><script>window.hacked = true</script>';
    mockApi(
      routes(
        detail({
          lead: lead({ message: hostile, contactName: '<b>Bold</b>' }),
          contact: { ...contact(CONTACT, '<b>Bold</b>', '+14155550101') },
        }),
      ),
    );
    const { container } = renderApp(`/t/${TENANT}/leads/${LEAD}`);
    expect(await screen.findByText(hostile)).toBeInTheDocument();
    expect(container.querySelector('img, script, b')).toBeNull();
    expect((window as unknown as { hacked?: boolean }).hacked).toBeUndefined();
  });

  it('asks for a reason only when a lead is marked lost', async () => {
    const api = mockApi({
      ...routes(),
      [`PATCH ${BASE}/leads/${LEAD}`]: { body: lead({ status: 'lost', lostReason: 'Too far' }) },
    });
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    await screen.findByRole('heading', { level: 1, name: 'Casey Customer' });
    expect(screen.queryByLabelText('Reason lost')).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'lost');
    await userEvent.type(screen.getByLabelText('Reason lost'), 'Too far');
    await userEvent.click(screen.getByRole('button', { name: 'Save status' }));
    await waitFor(() => {
      expect(api.calls.find((call) => call.method === 'PATCH')?.body).toEqual({
        status: 'lost',
        lostReason: 'Too far',
      });
    });
  });

  it('offers only people who can work leads as assignees', async () => {
    const api = mockApi({
      ...routes(),
      [`PUT ${BASE}/leads/${LEAD}/assignee`]: {
        body: lead({ assignedMembershipId: MEMBER, assignedName: 'Dana Dispatcher' }),
      },
    });
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    const select = await screen.findByLabelText('Assigned to');
    await waitFor(() =>
      expect(
        within(select)
          .getAllByRole('option')
          .map((option) => option.textContent),
      ).toEqual(['Nobody yet', 'Dana Dispatcher']),
    );
    await userEvent.selectOptions(select, MEMBER);
    await waitFor(() => {
      expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({
        membershipId: MEMBER,
      });
    });
  });

  it('adds a note', async () => {
    const api = mockApi({
      ...routes(),
      [`POST ${BASE}/leads/${LEAD}/notes`]: {
        status: 201,
        body: {
          id: '01930000-0000-7000-8000-0000000000e2',
          leadId: LEAD,
          type: 'note_added',
          actorName: 'Olivia Owner',
          data: { text: 'Prefers mornings.' },
          createdAt: ISO,
        },
      },
    });
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    await userEvent.type(await screen.findByLabelText('Add a note'), 'Prefers mornings.');
    await userEvent.click(screen.getByRole('button', { name: 'Add note' }));
    await waitFor(() => {
      expect(api.calls.find((call) => call.path.endsWith('/notes'))?.body).toEqual({
        text: 'Prefers mornings.',
      });
    });
  });

  it('says so when the lead does not exist', async () => {
    mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/leads/${LEAD}`]: {
        status: 404,
        body: { error: { code: 'not_found', message: 'Lead not found', requestId: 'r' } },
      },
      [`${BASE}/members`]: { body: { items: [] } },
    });
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    expect(await screen.findByText('Lead not found')).toBeInTheDocument();
  });
});

describe('possible duplicates', () => {
  const routes = (role: TenantRole = 'owner') => ({
    '/api/v1/auth/me': { body: meAs(role) },
    [`${BASE}/duplicates`]: { body: { items: [duplicate] } },
  });

  it('shows both customers and why they were paired', async () => {
    mockApi(routes());
    const { container } = renderApp(`/t/${TENANT}/duplicates`);
    expect(
      await screen.findByRole('heading', { name: 'Casey Customer and K. Customer' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Same email address, different phone number.')).toBeInTheDocument();
    expect(screen.getByText(/2 requests/)).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('merges only after confirmation, keeping the chosen customer', async () => {
    const api = mockApi({
      ...routes(),
      [`POST ${BASE}/duplicates/${DUPLICATE}/merge`]: { body: { ok: true } },
    });
    renderApp(`/t/${TENANT}/duplicates`);
    await userEvent.click(await screen.findByRole('button', { name: 'Merge into K. Customer' }));
    expect(api.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(screen.getByText(/Merge Casey Customer into K. Customer\?/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Merge' }));
    await waitFor(() => {
      expect(api.calls.find((call) => call.method === 'POST')?.body).toEqual({
        keepContactId: OTHER_CONTACT,
      });
    });
  });

  it('records that two customers are different people', async () => {
    const api = mockApi({
      ...routes(),
      [`POST ${BASE}/duplicates/${DUPLICATE}/dismiss`]: { body: { ok: true } },
    });
    renderApp(`/t/${TENANT}/duplicates`);
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Casey Customer and K. Customer are different people',
      }),
    );
    await waitFor(() => {
      expect(api.calls.some((call) => call.path.endsWith('/dismiss'))).toBe(true);
    });
  });

  it('is not shown to an analyst', async () => {
    const api = mockApi({ '/api/v1/auth/me': { body: meAs('analyst') } });
    renderApp(`/t/${TENANT}/duplicates`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(api.calls.some((call) => call.path.endsWith('/duplicates'))).toBe(false);
  });
});

describe('public request form', () => {
  const FORM = '/api/v1/public/b/acme-plumbing/request-form';
  const SUBMIT = '/api/v1/public/b/acme-plumbing/requests';
  const formBody = {
    businessName: 'Acme Plumbing',
    country: 'US',
    services: [{ key: 'leak-repair', name: 'Leak repair' }],
    consentText:
      'I agree that Acme Plumbing may contact me by phone, text message or email about this request.',
    marketingConsentText:
      'I would also like to receive offers and news from Acme Plumbing. I can opt out at any time.',
  };

  it('is shown without signing in and does not ask who the visitor is', async () => {
    const api = mockApi({ [FORM]: { body: formBody } });
    const { container } = renderApp('/r/acme-plumbing');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Request service from Acme Plumbing' }),
    ).toBeInTheDocument();
    expect(api.calls.map((call) => call.path)).toEqual([FORM]);
    expect(await accessibilityViolations(container)).toEqual([]);
    // The trap field is in the page for bots, and hidden from people and assistive technology.
    const trap = container.querySelector('input[name="companyWebsite"]');
    expect(trap).not.toBeNull();
    expect(trap?.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(trap).toHaveAttribute('tabindex', '-1');
  });

  it('will not send without consent', async () => {
    const api = mockApi({ [FORM]: { body: formBody } });
    renderApp('/r/acme-plumbing');
    await userEvent.type(await screen.findByLabelText('Your name'), 'Casey Customer');
    await userEvent.type(screen.getByLabelText('Phone number'), '+1 415 555 0101');
    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Please agree to be contacted about your request.',
    );
    expect(api.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('sends the request with campaign values from the link and thanks the customer', async () => {
    const api = mockApi({
      [FORM]: { body: formBody },
      [`POST ${SUBMIT}`]: { status: 202, body: { received: true } },
    });
    renderApp('/r/acme-plumbing?utm_source=google&utm_campaign=spring');
    await userEvent.type(await screen.findByLabelText('Your name'), 'Casey Customer');
    await userEvent.type(screen.getByLabelText('Email address'), 'casey@example.test');
    await userEvent.selectOptions(screen.getByLabelText('What do you need?'), 'leak-repair');
    await userEvent.type(screen.getByLabelText('How can we help?'), 'Kitchen tap is leaking.');
    await userEvent.click(screen.getByLabelText(formBody.consentText));
    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));

    expect(await screen.findByRole('heading', { level: 1, name: 'Thank you' })).toBeInTheDocument();
    expect(screen.getByText(/call your local emergency number/)).toBeInTheDocument();
    const sent = api.calls.find((call) => call.method === 'POST')?.body as Record<string, unknown>;
    expect(sent).toMatchObject({
      name: 'Casey Customer',
      email: 'casey@example.test',
      phone: '',
      serviceKey: 'leak-repair',
      message: 'Kitchen tap is leaking.',
      consent: true,
      marketingConsent: false,
      companyWebsite: '',
      utm: { source: 'google', campaign: 'spring' },
    });
    expect(sent.idempotencyKey).toMatch(/^web_[0-9a-f]{32}$/);
    expect(typeof sent.elapsedMs).toBe('number');
    // Nothing identifies a tenant except the slug in the address.
    expect(JSON.stringify(sent)).not.toMatch(/tenantId/);
  });

  it('keeps the same request key when the customer has to send again', async () => {
    let attempts = 0;
    const api = mockApi({
      [FORM]: { body: formBody },
      [`POST ${SUBMIT}`]: () => {
        attempts += 1;
        return attempts === 1
          ? {
              status: 500,
              body: {
                error: { code: 'internal', message: 'Something went wrong', requestId: 'r' },
              },
            }
          : { status: 202, body: { received: true } };
      },
    });
    renderApp('/r/acme-plumbing');
    await userEvent.type(await screen.findByLabelText('Your name'), 'Casey Customer');
    await userEvent.type(screen.getByLabelText('Phone number'), '+14155550101');
    await userEvent.click(screen.getByLabelText(formBody.consentText));
    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    // What the customer typed is still there.
    expect(screen.getByLabelText('Your name')).toHaveValue('Casey Customer');
    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));
    await screen.findByRole('heading', { level: 1, name: 'Thank you' });
    const keys = api.calls
      .filter((call) => call.method === 'POST')
      .map((call) => (call.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
  });

  it('shows field errors from the server beside the field', async () => {
    mockApi({
      [FORM]: { body: formBody },
      [`POST ${SUBMIT}`]: {
        status: 400,
        body: {
          error: {
            code: 'validation_failed',
            message: 'Check the form and try again',
            requestId: 'r',
            details: [
              { path: 'body/phone', message: 'Enter a phone number with its country code' },
            ],
          },
        },
      },
    });
    renderApp('/r/acme-plumbing');
    await userEvent.type(await screen.findByLabelText('Your name'), 'Casey Customer');
    await userEvent.type(screen.getByLabelText('Phone number'), '555');
    await userEvent.click(screen.getByLabelText(formBody.consentText));
    await userEvent.click(screen.getByRole('button', { name: 'Send request' }));
    expect(
      await screen.findByText('Enter a phone number with its country code'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Phone number')).toHaveAttribute('aria-invalid', 'true');
  });

  it('says the page does not exist for an unknown business', async () => {
    mockApi({
      '/api/v1/public/b/nobody-here/request-form': {
        status: 404,
        body: { error: { code: 'not_found', message: 'Page not found', requestId: 'r' } },
      },
    });
    renderApp('/r/nobody-here');
    expect(await screen.findByText('This page does not exist')).toBeInTheDocument();
  });
});

describe('recording that a customer agreed', () => {
  it('sends the answer and how it was given', async () => {
    const detail = {
      lead: lead(),
      contact: {
        id: CONTACT,
        name: 'Casey Customer',
        phones: ['+14155550123'],
        emails: [],
        consents: [],
        createdAt: ISO,
      },
      timeline: [],
      otherLeads: [],
      duplicates: [],
    };
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/leads/${LEAD}`]: { body: detail },
      [`${BASE}/leads/${LEAD}/evidence`]: { body: { items: [], canRequest: false } },
      [`${BASE}/members`]: { body: { items: [] } },
      [`POST ${BASE}/leads/${LEAD}/consent`]: { body: detail },
    });
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    const form = await screen.findByRole('form', { name: "Record the customer's answer" });
    await userEvent.selectOptions(within(form).getByLabelText('How they told you'), 'in_person');
    await userEvent.click(within(form).getByRole('button', { name: 'Save answer' }));
    await waitFor(() =>
      expect(api.calls.find((call) => call.path.endsWith('/consent'))?.body).toEqual({
        granted: true,
        method: 'in_person',
      }),
    );
  });
});
