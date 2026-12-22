import type { MeResponse, TenantRole } from '@quotering/shared';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { buildNavigation } from '../src/layouts/AppLayout';
import { amountToText, parseAmount } from '../src/lib/money';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const SERVICE = '01930000-0000-7000-8000-0000000000c1';
const QUESTION = '01930000-0000-7000-8000-0000000000c2';
const PRICE = '01930000-0000-7000-8000-0000000000c3';
const BASE = `/api/v1/t/${TENANT}`;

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

const checklist = (done: string[], mode: 'test' | 'live' = 'test') => {
  const required = ['profile', 'location', 'services', 'hours', 'service_area', 'pricing'];
  return {
    mode,
    activatedAt: mode === 'live' ? '2026-12-01T10:00:00.000Z' : null,
    readyToActivate: required.every((key) => done.includes(key)),
    items: [...required, 'emergency', 'ai'].map((key) => ({
      key,
      done: done.includes(key),
      required: required.includes(key),
    })),
  };
};
const service = {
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
  questions: [
    {
      id: QUESTION,
      key: 'active-leak',
      prompt: 'Is water leaking right now?',
      answerType: 'yes_no',
      options: [],
      required: true,
    },
  ],
};

describe('money on screen', () => {
  it('converts typed amounts to whole cents without rounding errors', () => {
    expect(parseAmount('19.99')).toBe(1999);
    expect(parseAmount('149')).toBe(14900);
    expect(parseAmount('149.5')).toBe(14950);
    expect(parseAmount('1,250.00')).toBe(125000);
    expect(parseAmount('0.07')).toBe(7);
    expect(amountToText(14950)).toBe('149.50');
    expect(amountToText(7)).toBe('0.07');
  });

  it.each(['', '-5', '12.345', 'abc', '1e3', '12.'])('rejects %j', (text) => {
    expect(parseAmount(text)).toBeNull();
  });
});

describe('navigation', () => {
  const labels = (role: TenantRole) => {
    const me = meAs(role);
    return buildNavigation(me, me.memberships[0]).flatMap((section) =>
      section.items.map((item) => item.label),
    );
  };

  it('shows setup to an owner, including the pricebook', () => {
    expect(labels('owner')).toEqual(
      expect.arrayContaining(['Getting started', 'Services', 'Pricebook', 'Assistant']),
    );
  });

  it('hides the pricebook from a dispatcher and all setup from a technician', () => {
    expect(labels('dispatcher')).toContain('Services');
    expect(labels('dispatcher')).toContain('Pricebook');
    expect(labels('technician')).not.toContain('Getting started');
    expect(labels('technician')).not.toContain('Pricebook');
  });
});

describe('getting started', () => {
  it('lists what is left to do and does not offer to go live yet', async () => {
    mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/onboarding`]: { body: checklist(['profile', 'services']) },
    });
    const { container } = renderApp(`/t/${TENANT}/setup`);
    expect(await screen.findByText('Test mode')).toBeInTheDocument();
    const hours = within(screen.getByRole('main'))
      .getByRole('link', { name: 'Opening hours' })
      .closest('li');
    expect(within(hours as HTMLElement).getByText('To do')).toBeInTheDocument();
    const services = within(screen.getByRole('main'))
      .getByRole('link', { name: 'Services' })
      .closest('li');
    expect(within(services as HTMLElement).getByText('Done')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Go live' })).not.toBeInTheDocument();
    expect(screen.getByText('Finish the required steps below to go live.')).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('asks for confirmation before going live', async () => {
    const all = ['profile', 'location', 'services', 'hours', 'service_area', 'pricing'];
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/onboarding`]: { body: checklist(all) },
      [`POST ${BASE}/mode`]: { body: checklist(all, 'live') },
    });
    renderApp(`/t/${TENANT}/setup`);
    await userEvent.click(await screen.findByRole('button', { name: 'Go live' }));
    expect(api.calls.some((call) => call.path === `${BASE}/mode`)).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
    expect(await screen.findByText('Live')).toBeInTheDocument();
    expect(api.calls.find((call) => call.path === `${BASE}/mode`)?.body).toEqual({ mode: 'live' });
  });

  it('shows the reason when the server refuses to go live', async () => {
    const all = ['profile', 'location', 'services', 'hours', 'service_area', 'pricing'];
    mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/onboarding`]: { body: checklist(all) },
      [`POST ${BASE}/mode`]: {
        status: 422,
        body: {
          error: {
            code: 'rule_violation',
            message: 'Finish setup before going live',
            requestId: 'r',
          },
        },
      },
    });
    renderApp(`/t/${TENANT}/setup`);
    await userEvent.click(await screen.findByRole('button', { name: 'Go live' }));
    await userEvent.click(screen.getByRole('button', { name: 'Go live' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Finish setup before going live');
  });

  it('is not shown to a technician', async () => {
    const api = mockApi({ '/api/v1/auth/me': { body: meAs('technician') } });
    renderApp(`/t/${TENANT}/setup`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(api.calls.some((call) => call.path.endsWith('/onboarding'))).toBe(false);
  });
});

describe('services', () => {
  const routes = () => ({
    '/api/v1/auth/me': { body: meAs('owner') },
    [`${BASE}/services`]: { body: { items: [service] } },
    [`${BASE}/templates`]: {
      body: {
        items: [
          {
            key: 'plumbing',
            name: 'Plumbing',
            industry: 'plumbing',
            description: 'Common plumbing jobs.',
            version: 1,
            serviceCount: 8,
            appliedVersion: null,
          },
        ],
      },
    },
  });

  it('applies a template and reports what was added', async () => {
    const api = mockApi({
      ...routes(),
      [`POST ${BASE}/templates/apply`]: {
        body: { key: 'plumbing', version: 1, servicesAdded: 8, questionsAdded: 21 },
      },
    });
    const { container } = renderApp(`/t/${TENANT}/services`);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Apply the Plumbing template' }),
    );
    expect(await screen.findByText('Added 8 services and 21 questions.')).toBeInTheDocument();
    expect(api.calls.find((call) => call.path === `${BASE}/templates/apply`)?.body).toEqual({
      key: 'plumbing',
    });
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('edits questions and sends the kept question with its identity', async () => {
    const api = mockApi({
      ...routes(),
      [`PUT ${BASE}/services/${SERVICE}/questions`]: { body: service },
    });
    renderApp(`/t/${TENANT}/services`);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Edit questions for Leak repair' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Add a question' }));
    const second = screen.getByRole('group', { name: 'Question 2' });
    await userEvent.type(within(second).getByLabelText('Question'), 'Where is the leak?');
    await userEvent.selectOptions(within(second).getByLabelText('Answer'), 'single_choice');
    await userEvent.type(within(second).getByLabelText('Choices'), 'Kitchen, Bathroom');
    await userEvent.click(screen.getByRole('button', { name: 'Save questions' }));

    const sent = api.calls.find((call) => call.path.endsWith('/questions'))?.body;
    expect(sent).toEqual({
      questions: [
        {
          id: QUESTION,
          prompt: 'Is water leaking right now?',
          answerType: 'yes_no',
          options: [],
          required: true,
        },
        {
          prompt: 'Where is the leak?',
          answerType: 'single_choice',
          options: ['Kitchen', 'Bathroom'],
          required: false,
        },
      ],
    });
  });

  it('lets a dispatcher look but not change', async () => {
    mockApi({ ...routes(), '/api/v1/auth/me': { body: meAs('dispatcher') } });
    renderApp(`/t/${TENANT}/services`);
    expect(await screen.findByText('Leak repair')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Apply the/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add service' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Edit questions/ })).not.toBeInTheDocument();
  });
});

describe('pricebook', () => {
  const routes = (role: TenantRole = 'owner') => ({
    '/api/v1/auth/me': { body: meAs(role) },
    [`${BASE}/services`]: { body: { items: [service] } },
    [`${BASE}/price-items`]: {
      body: {
        currency: 'USD',
        items: [
          {
            id: PRICE,
            serviceId: SERVICE,
            name: 'Leak repair',
            kind: 'range',
            amountCents: 15000,
            maxAmountCents: 45000,
            unitLabel: null,
            taxable: true,
            active: true,
          },
        ],
      },
    },
  });

  it('shows prices in the business currency', async () => {
    mockApi(routes());
    const { container } = renderApp(`/t/${TENANT}/pricing`);
    expect(await screen.findByText('$150.00 to $450.00')).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('sends a typed amount as whole cents', async () => {
    const api = mockApi({
      ...routes(),
      [`POST ${BASE}/price-items`]: {
        status: 201,
        body: {
          id: PRICE,
          serviceId: null,
          name: 'Call-out fee',
          kind: 'fixed',
          amountCents: 8999,
          maxAmountCents: null,
          unitLabel: null,
          taxable: true,
          active: true,
        },
      },
    });
    renderApp(`/t/${TENANT}/pricing`);
    await userEvent.type(await screen.findByLabelText('Name'), 'Call-out fee');
    await userEvent.type(screen.getByLabelText('Amount (USD)'), '89.99');
    await userEvent.click(screen.getByRole('button', { name: 'Add price' }));
    const call = await vi_waitForCall(api, `${BASE}/price-items`, 'POST');
    expect(call.body).toMatchObject({
      name: 'Call-out fee',
      kind: 'fixed',
      amountCents: 8999,
      maxAmountCents: null,
      taxable: true,
    });
  });

  it('does not send an amount that is not a number', async () => {
    const api = mockApi(routes());
    renderApp(`/t/${TENANT}/pricing`);
    await userEvent.type(await screen.findByLabelText('Name'), 'Call-out fee');
    await userEvent.type(screen.getByLabelText('Amount (USD)'), 'about 90');
    await userEvent.click(screen.getByRole('button', { name: 'Add price' }));
    expect(await screen.findByText('Enter an amount such as 149 or 149.50')).toBeInTheDocument();
    expect(api.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('is not shown to an analyst, and no prices are requested', async () => {
    const api = mockApi(routes('analyst'));
    renderApp(`/t/${TENANT}/pricing`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(api.calls.some((call) => call.path.endsWith('/price-items'))).toBe(false);
  });
});

describe('opening hours', () => {
  it('saves only the days marked open', async () => {
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/hours`]: {
        body: {
          timeZone: 'America/New_York',
          intervals: [{ weekday: 1, opens: '09:00', closes: '17:00' }],
        },
      },
      [`${BASE}/holidays`]: { body: { items: [] } },
      [`PUT ${BASE}/hours`]: { body: { timeZone: 'America/New_York', intervals: [] } },
    });
    const { container } = renderApp(`/t/${TENANT}/hours`);
    expect(
      await screen.findByText('Times are in the business time zone, America/New_York.'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Open on Tuesday' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save hours' }));
    const call = await vi_waitForCall(api, `${BASE}/hours`, 'PUT');
    expect(call.body).toEqual({
      intervals: [
        { weekday: 1, opens: '09:00', closes: '17:00' },
        { weekday: 2, opens: '09:00', closes: '17:00' },
      ],
    });
    expect(await accessibilityViolations(container)).toEqual([]);
  });
});

describe('service area', () => {
  it('names the entries the server rejected', async () => {
    mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/service-areas`]: { body: { items: [] } },
      [`PUT ${BASE}/service-areas`]: {
        status: 400,
        body: {
          error: {
            code: 'validation_failed',
            message: 'Some entries are not valid',
            requestId: 'r',
            details: [{ path: 'body/areas/1/value', message: 'Not a valid postal code' }],
          },
        },
      },
    });
    renderApp(`/t/${TENANT}/service-area`);
    await userEvent.type(await screen.findByLabelText('Postal codes'), '94107, 9410');
    await userEvent.click(screen.getByRole('button', { name: 'Save service area' }));
    expect(await screen.findByText('9410: Not a valid postal code')).toBeInTheDocument();
  });
});

describe('assistant settings', () => {
  it('states the protections that cannot be switched off', async () => {
    mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/ai-settings`]: {
        body: {
          enabled: false,
          followUpAfterHours: null,
          assistantName: 'Assistant',
          tone: 'friendly',
          greeting: null,
          languages: ['en'],
          maySharePrices: false,
          mayOfferBooking: false,
          afterHours: 'take_message',
          handoffAfterMisunderstandings: 2,
          highValueThresholdCents: null,
          businessFacts: '',
        },
      },
    });
    const { container } = renderApp(`/t/${TENANT}/assistant`);
    expect(await screen.findByLabelText('Assistant name')).toHaveValue('Assistant');
    expect(screen.getByText(/always tells customers it is an AI assistant/)).toBeInTheDocument();
    // Settings that have no effect yet are not offered.
    expect(screen.queryByLabelText('Share prices from the pricebook')).not.toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });
});

/** Waits for a request the page makes after a click. */
async function vi_waitForCall(
  api: { calls: Array<{ path: string; method: string; body?: unknown }> },
  path: string,
  method: string,
) {
  const { waitFor } = await import('@testing-library/react');
  return waitFor(() => {
    const call = api.calls.find((c) => c.path === path && c.method === method);
    if (!call) throw new Error(`No ${method} ${path} yet`);
    return call;
  });
}
