import type { MeResponse, TenantRole } from '@quotering/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { describeReply } from '../src/pages/calls/CallsPage';
import { describeEvent } from '../src/pages/leads/LeadDetailPage';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const CALL = '01930000-0000-7000-8000-0000000000f1';
const LEAD = '01930000-0000-7000-8000-0000000000f2';
const NUMBER = '01930000-0000-7000-8000-0000000000f3';
const OPT_OUT = '01930000-0000-7000-8000-0000000000f4';
const ISO = '2026-12-01T10:00:00.000Z';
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

const aCall = (overrides: Record<string, unknown> = {}) => ({
  id: CALL,
  status: 'missed',
  fromNumber: '+14155550123',
  toNumber: '+14155550100',
  numberLabel: 'Main line',
  contactId: null,
  contactName: null,
  leadId: LEAD,
  afterHours: false,
  durationSeconds: null,
  reply: { status: 'sent', blockedReason: null },
  isTest: false,
  startedAt: ISO,
  ...overrides,
});
const aNumber = (overrides: Record<string, unknown> = {}) => ({
  id: NUMBER,
  number: '+14155550100',
  label: 'Main line',
  forwardTo: '+14155550199',
  smsEnabled: true,
  voiceEnabled: true,
  whatsappEnabled: false,
  approved: true,
  createdAt: ISO,
  ...overrides,
});
const settings = (overrides: Record<string, unknown> = {}) => ({
  enabled: false,
  replyAfterHours: true,
  missedCallTemplate: 'Hi, this is {business}. Sorry we missed your call.',
  afterHoursTemplate: 'Hi, this is {business}. We are closed right now.',
  ringSeconds: 20,
  screenCalls: true,
  respectQuietHours: true,
  testRecipients: [],
  quietHours: { start: '21:00', end: '08:00' },
  availableChannels: ['sms'],
  ...overrides,
});
const WEBHOOKS = {
  voice: 'https://api.example.test/webhooks/twilio/voice',
  sms: 'https://api.example.test/webhooks/twilio/sms',
  status: 'https://api.example.test/webhooks/twilio/voice/status',
};

describe('wording', () => {
  it('says what happened with the text reply', () => {
    const reply = (status: string, blockedReason: string | null = null) =>
      describeReply(aCall({ reply: { status, blockedReason } }) as never);
    expect(reply('sent')).toBe('Text reply sent');
    expect(reply('delivered')).toBe('Text reply delivered');
    expect(reply('queued')).toBe('Text reply on its way');
    expect(reply('failed')).toBe('Text reply could not be delivered');
    expect(reply('unconfirmed')).toContain('Please call back');
    expect(reply('blocked', 'suppressed')).toBe('Not sent. The customer asked not to be messaged.');
    expect(describeReply(aCall({ status: 'answered', reply: null }) as never)).toBe('Not needed');
    expect(describeReply(aCall({ fromNumber: null, reply: null }) as never)).toContain(
      'hid their number',
    );
    expect(describeReply(aCall({ reply: null }) as never)).toBe('No reply sent');
  });

  it('describes calls and messages on a lead timeline', () => {
    const event = (type: string, data: Record<string, unknown>) =>
      ({ id: LEAD, leadId: LEAD, type, actorName: null, data, createdAt: ISO }) as never;
    expect(describeEvent(event('call_missed', { afterHours: true }))).toBe(
      'Missed call, outside opening hours',
    );
    expect(describeEvent(event('call_missed', { afterHours: null }))).toBe('Missed call');
    expect(describeEvent(event('message_sent', { body: 'Sorry we missed you' }))).toBe(
      'Message sent: Sorry we missed you',
    );
    expect(describeEvent(event('message_received', { body: 'Boiler broken' }))).toBe(
      'Message received: Boiler broken',
    );
    expect(describeEvent(event('opted_out', {}))).toBe('Asked not to receive messages');
    expect(describeEvent(event('opted_in', {}))).toBe('Agreed to receive messages again');
  });
});

describe('calls page', () => {
  const routes = (role: TenantRole = 'owner', items: unknown[] = [aCall()]) => ({
    '/api/v1/auth/me': { body: meAs(role) },
    [`${BASE}/calls`]: { body: { items, nextCursor: null } },
  });

  it('lists calls with the outcome and what happened with the reply', async () => {
    mockApi(
      routes('owner', [
        aCall(),
        aCall({
          id: '01930000-0000-7000-8000-0000000000f9',
          contactName: 'Casey Customer',
          afterHours: true,
          isTest: true,
          reply: { status: 'blocked', blockedReason: 'quiet_hours' },
        }),
      ]),
    );
    const { container } = renderApp(`/t/${TENANT}/calls`);
    const main = within(await screen.findByRole('main'));
    const first = (await main.findByRole('link', { name: '+14155550123' })).closest('tr');
    expect(first).not.toBeNull();
    expect(within(first as HTMLElement).getByText('Missed')).toBeInTheDocument();
    expect(within(first as HTMLElement).getByText('Text reply sent')).toBeInTheDocument();
    expect(main.getByRole('link', { name: '+14155550123' })).toHaveAttribute(
      'href',
      `/t/${TENANT}/leads/${LEAD}`,
    );
    const second = main.getByRole('link', { name: 'Casey Customer' }).closest('tr');
    expect(within(second as HTMLElement).getByText('Closed')).toBeInTheDocument();
    expect(within(second as HTMLElement).getByText('Test')).toBeInTheDocument();
    expect(
      within(second as HTMLElement).getByText(/Not sent\. It was outside the hours/),
    ).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('asks the server for the chosen outcome', async () => {
    const api = mockApi(routes());
    renderApp(`/t/${TENANT}/calls`);
    const main = within(await screen.findByRole('main'));
    await main.findByRole('link', { name: '+14155550123' });
    await userEvent.selectOptions(main.getByLabelText('Show'), 'missed');
    await waitFor(() => {
      expect(api.calls.filter((call) => call.path === `${BASE}/calls`).at(-1)?.query).toBe(
        'status=missed',
      );
    });
  });

  it('explains an empty list, and is closed to roles without access', async () => {
    mockApi(routes('owner', []));
    const first = renderApp(`/t/${TENANT}/calls`);
    expect(await screen.findByText('No calls yet')).toBeInTheDocument();
    first.unmount();

    const api = mockApi(routes('technician'));
    renderApp(`/t/${TENANT}/calls`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(api.calls.some((call) => call.path === `${BASE}/calls`)).toBe(false);
  });
});

describe('phone and text replies page', () => {
  const routes = (role: TenantRole = 'owner') => ({
    '/api/v1/auth/me': { body: meAs(role) },
    [`${BASE}/phone-numbers`]: { body: { items: [aNumber()], webhooks: WEBHOOKS } },
    [`${BASE}/recovery-settings`]: { body: settings() },
    [`${BASE}/suppressions`]: {
      body: {
        items: [
          {
            id: OPT_OUT,
            channel: 'sms',
            address: '+14155550150',
            reason: 'stop_keyword',
            createdAt: ISO,
          },
          {
            id: '01930000-0000-7000-8000-0000000000f5',
            channel: 'sms',
            address: '+14155550151',
            reason: 'manual',
            createdAt: ISO,
          },
        ],
      },
    },
  });

  it('shows numbers, reply settings and opt-outs', async () => {
    mockApi(routes());
    const { container } = renderApp(`/t/${TENANT}/phone`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText('Calls ring +14155550199 · Texts on')).toBeInTheDocument();
    expect(main.getByText(WEBHOOKS.voice)).toBeInTheDocument();
    expect(await main.findByLabelText('Text the caller when a call is missed')).not.toBeChecked();
    expect(main.getByLabelText('Do not text between 21:00 and 08:00')).toBeChecked();
    expect(await main.findByText('Texted STOP')).toBeInTheDocument();
    // An opt-out the customer made cannot be removed by the business.
    expect(
      main.queryByRole('button', { name: 'Remove opt-out for +14155550150' }),
    ).not.toBeInTheDocument();
    expect(
      main.getByRole('button', { name: 'Remove opt-out for +14155550151' }),
    ).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('adds a number', async () => {
    const api = mockApi({
      ...routes(),
      [`POST ${BASE}/phone-numbers`]: { status: 201, body: aNumber() },
    });
    renderApp(`/t/${TENANT}/phone`);
    const form = within(await screen.findByRole('form', { name: 'Add a number' }));
    await userEvent.type(form.getByLabelText(/Business number/), '+1 415 555 0100');
    await userEvent.type(form.getByLabelText(/Ring this phone/), '+14155550199');
    await userEvent.click(form.getByLabelText('Send and receive texts on this number'));
    await userEvent.click(form.getByRole('button', { name: 'Add number' }));
    await waitFor(() => {
      expect(api.calls.find((call) => call.method === 'POST')?.body).toEqual({
        number: '+1 415 555 0100',
        label: 'Main line',
        forwardTo: '+14155550199',
        smsEnabled: false,
        voiceEnabled: true,
      });
    });
  });

  it('shows why a number was refused', async () => {
    mockApi({
      ...routes(),
      [`POST ${BASE}/phone-numbers`]: {
        status: 409,
        body: { error: { code: 'conflict', message: 'This number is already registered.' } },
      },
    });
    renderApp(`/t/${TENANT}/phone`);
    const form = within(await screen.findByRole('form', { name: 'Add a number' }));
    await userEvent.type(form.getByLabelText(/Business number/), '+14155550100');
    await userEvent.click(form.getByRole('button', { name: 'Add number' }));
    expect(await form.findByText('This number is already registered.')).toBeInTheDocument();
  });

  it('removes a number only after confirmation', async () => {
    const api = mockApi({
      ...routes(),
      [`DELETE ${BASE}/phone-numbers/${NUMBER}`]: { body: { ok: true } },
    });
    renderApp(`/t/${TENANT}/phone`);
    await userEvent.click(await screen.findByRole('button', { name: 'Remove Main line' }));
    expect(api.calls.some((call) => call.method === 'DELETE')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Remove number' }));
    await waitFor(() => expect(api.calls.some((call) => call.method === 'DELETE')).toBe(true));
  });

  it('saves the reply settings', async () => {
    const api = mockApi({
      ...routes(),
      [`PUT ${BASE}/recovery-settings`]: { body: settings({ enabled: true }) },
    });
    renderApp(`/t/${TENANT}/phone`);
    await userEvent.click(await screen.findByLabelText('Text the caller when a call is missed'));
    await userEvent.type(screen.getByLabelText('Test numbers'), '+14155550111, +14155550112');
    await userEvent.click(screen.getByRole('button', { name: 'Save reply settings' }));
    await waitFor(() => {
      expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({
        enabled: true,
        replyAfterHours: true,
        respectQuietHours: true,
        screenCalls: true,
        missedCallTemplate: 'Hi, this is {business}. Sorry we missed your call.',
        afterHoursTemplate: 'Hi, this is {business}. We are closed right now.',
        ringSeconds: 20,
        testRecipients: ['+14155550111', '+14155550112'],
      });
    });
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
  });

  it('warns when text replies are not available for the country', async () => {
    mockApi({
      ...routes(),
      [`${BASE}/recovery-settings`]: { body: settings({ availableChannels: [] }) },
    });
    renderApp(`/t/${TENANT}/phone`);
    expect(await screen.findByText('Text replies are not available yet')).toBeInTheDocument();
  });

  it('records an opt-out', async () => {
    const api = mockApi({
      ...routes(),
      [`POST ${BASE}/suppressions`]: {
        status: 201,
        body: {
          id: '01930000-0000-7000-8000-0000000000f6',
          channel: 'sms',
          address: '+14155550160',
          reason: 'manual',
          createdAt: ISO,
        },
      },
    });
    renderApp(`/t/${TENANT}/phone`);
    const form = within(await screen.findByRole('form', { name: 'Add an opt-out' }));
    await userEvent.type(form.getByLabelText(/Number that asked/), '+14155550160');
    await userEvent.click(form.getByRole('button', { name: 'Add opt-out' }));
    await waitFor(() => {
      expect(api.calls.find((call) => call.method === 'POST')?.body).toEqual({
        address: '+14155550160',
      });
    });
  });

  it('shows a dispatcher the settings read-only, without the numbers', async () => {
    const api = mockApi(routes('dispatcher'));
    renderApp(`/t/${TENANT}/phone`);
    const checkbox = await screen.findByLabelText('Text the caller when a call is missed');
    expect(checkbox).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save reply settings' })).not.toBeInTheDocument();
    expect(screen.queryByText('Business numbers')).not.toBeInTheDocument();
    expect(api.calls.some((call) => call.path === `${BASE}/phone-numbers`)).toBe(false);
    // Dispatchers do record opt-outs.
    expect(await screen.findByRole('form', { name: 'Add an opt-out' })).toBeInTheDocument();
  });
});
