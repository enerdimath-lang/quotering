import type { MeResponse, TenantRole } from '@quotering/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { audienceOf } from '../src/pages/campaigns/CampaignsPage';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const CAMPAIGN = '01930000-0000-7000-8000-0000000000e1';
const REQUEST = '01930000-0000-7000-8000-0000000000e2';
const VISIT = '01930000-0000-7000-8000-0000000000e3';
const BASE = `/api/v1/t/${TENANT}`;
const ISO = '2026-12-01T10:00:00.000Z';
const TOKEN = 'f'.repeat(43);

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
const me = (role: TenantRole) => ({ '/api/v1/auth/me': { body: meAs(role) } });

const aCampaign = (overrides: Record<string, unknown> = {}) => ({
  id: CAMPAIGN,
  name: 'Spring follow-up',
  kind: 'estimate_follow_up',
  audience: { kind: 'estimate_follow_up', daysSinceSent: 14 },
  message: 'Still thinking about that repair?',
  costCents: 9000,
  status: 'draft',
  createdAt: ISO,
  sentAt: null,
  createdByName: 'Olivia Owner',
  ...overrides,
});
const results = (overrides: Record<string, unknown> = {}) => ({
  campaign: aCampaign(),
  recipients: 0,
  sent: 0,
  blocked: {},
  replied: 0,
  booked: 0,
  paidCents: null,
  costPerBookedCents: null,
  ...overrides,
});

describe('campaign audiences', () => {
  it('turn what was chosen into what the API expects', () => {
    const values = { months: '18', serviceId: '', days: '21' };
    expect(audienceOf('reactivation', values)).toEqual({
      kind: 'reactivation',
      monthsSinceVisit: 18,
    });
    expect(audienceOf('seasonal', values)).toEqual({ kind: 'seasonal', serviceId: null });
    expect(audienceOf('estimate_follow_up', values)).toEqual({
      kind: 'estimate_follow_up',
      daysSinceSent: 21,
    });
  });
});

describe('campaigns', () => {
  it('shows who a new campaign would reach, and who is left out and why', async () => {
    const api = mockApi({
      ...me('owner'),
      [`${BASE}/services`]: { body: { items: [] } },
      [`POST ${BASE}/campaigns/preview`]: {
        body: {
          matching: 5,
          eligible: 2,
          excluded: { no_marketing_consent: 2, opted_out: 1, recently_contacted: 0, no_phone: 0 },
        },
      },
      [`POST ${BASE}/campaigns`]: { status: 201, body: aCampaign() },
      [`${BASE}/campaigns/${CAMPAIGN}`]: { body: results() },
    });
    const user = userEvent.setup();
    const { container } = renderApp(`/t/${TENANT}/campaigns/new`);
    const main = within(await screen.findByRole('main'));
    const reach = within(await main.findByRole('region', { name: 'Who it would reach' }));
    expect(await reach.findByText(/of 5 matching customers can be sent/)).toBeInTheDocument();
    expect(reach.getByText('Did not agree to marketing: 2')).toBeInTheDocument();
    expect(reach.getByText('Opted out: 1')).toBeInTheDocument();
    expect(reach.queryByText(/Heard from a campaign/)).not.toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);

    await user.type(main.getByLabelText('Name'), 'Spring follow-up');
    await user.type(main.getByLabelText('Message'), 'Still thinking about that repair?');
    await user.type(main.getByLabelText('What it cost (optional)'), '90');
    await user.click(main.getByRole('button', { name: 'Save as a draft' }));
    await waitFor(() =>
      expect(
        api.calls.find((c) => c.method === 'POST' && c.path === `${BASE}/campaigns`)?.body,
      ).toEqual({
        name: 'Spring follow-up',
        audience: { kind: 'reactivation', monthsSinceVisit: 12 },
        message: 'Still thinking about that repair?',
        costCents: 9000,
      }),
    );
  });

  it('shows results with cost per booked job only when there is a cost and a booking', async () => {
    mockApi({
      ...me('analyst'),
      [`${BASE}/campaigns/${CAMPAIGN}`]: {
        body: results({
          campaign: aCampaign({ status: 'sent', sentAt: ISO }),
          recipients: 3,
          sent: 2,
          blocked: { quiet_hours: 1 },
          replied: 1,
          booked: 0,
        }),
      },
    });
    renderApp(`/t/${TENANT}/campaigns/${CAMPAIGN}`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText('Nothing booked yet')).toBeInTheDocument();
    expect(main.getByText('Not known: payments are not connected')).toBeInTheDocument();
    expect(main.getByText(/does not prove the campaign caused them/)).toBeInTheDocument();
    expect(main.getByRole('row', { name: /quiet hours 1/ })).toBeInTheDocument();
    expect(main.queryByRole('button', { name: 'Send campaign' })).not.toBeInTheDocument();
  });
});

describe('reviews', () => {
  it('shows the settings and every request with its feedback', async () => {
    mockApi({
      ...me('owner'),
      [`${BASE}/review-settings`]: {
        body: { enabled: true, reviewUrl: 'https://g.page/r/acme/review', delayHours: 2 },
      },
      [`${BASE}/review-requests`]: {
        body: {
          items: [
            {
              id: REQUEST,
              contactName: 'Casey Customer',
              appointmentId: VISIT,
              status: 'sent',
              blockedReason: null,
              rating: 2,
              comment: 'Arrived late',
              createdAt: ISO,
              answeredAt: ISO,
            },
          ],
        },
      },
    });
    const { container } = renderApp(`/t/${TENANT}/reviews`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByDisplayValue('https://g.page/r/acme/review')).toBeInTheDocument();
    expect(main.getByText(/whatever they think of the work/)).toBeInTheDocument();
    expect(
      main.getByRole('row', { name: /Casey Customer .* Sent 2 of 5 Arrived late/ }),
    ).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });
});

describe('the customer’s feedback page', () => {
  it('offers the review link before and after answering, whatever the rating', async () => {
    const page = {
      businessName: 'Acme Plumbing',
      reviewUrl: 'https://g.page/r/acme/review',
      answered: false,
    };
    const api = mockApi({
      '/api/v1/public/b/acme-plumbing/feedback': (body) =>
        body ? { body: { ...page, answered: true } } : { body: page },
    });
    const user = userEvent.setup();
    const { container } = renderApp(`/f/acme-plumbing/${TOKEN}`);
    const link = await screen.findByRole('link', { name: 'Leave a public review' });
    expect(link).toHaveAttribute('href', 'https://g.page/r/acme/review');
    expect(await accessibilityViolations(container)).toEqual([]);

    await user.click(screen.getByLabelText('1'));
    await user.type(screen.getByLabelText(/Anything you want to tell us/), 'Arrived late');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Thank you for telling us how it went.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Leave a public review' })).toBeInTheDocument();
    const sent = api.calls.find((c) => c.method === 'POST');
    expect(sent?.body).toEqual({ rating: 1, comment: 'Arrived late' });
    expect(sent?.headers['x-link-token']).toBe(TOKEN);
  });

  it('confirms nothing on the return from payment', async () => {
    const api = mockApi({});
    renderApp('/p/acme-plumbing/done');
    expect(await screen.findByText(/Stripe is confirming your payment/)).toBeInTheDocument();
    expect(api.calls).toHaveLength(0);
  });
});
