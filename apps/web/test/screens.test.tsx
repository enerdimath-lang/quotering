import type { MeResponse, TenantRole } from '@quotering/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../src/lib/ErrorBoundary';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const BASE = `/api/v1/t/${TENANT}`;
const ISO = '2026-12-01T10:00:00.000Z';
const id = (n: number) => `01930000-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`;

const meAs = (role: TenantRole): MeResponse => ({
  user: {
    id: id(1),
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
});
const visit = {
  id: id(2),
  leadId: id(3),
  contactId: id(4),
  contactName: 'Casey Customer',
  serviceId: null,
  serviceName: 'Leak repair',
  technicianMembershipId: null,
  technicianName: 'Terry Tech',
  status: 'scheduled',
  startsAt: ISO,
  endsAt: '2026-12-01T11:00:00.000Z',
  timeZone: 'UTC',
  isEmergency: false,
  policyReasons: [],
  address: null,
  postalCode: null,
  notes: null,
  cancelReason: null,
  syncStatus: 'not_needed',
  createdAt: ISO,
};
const COUNTS = { body: { open: 4, needsReview: 2, unread: 3 } };

describe('the overview', () => {
  it('shows what is waiting, today’s visits and the links for customers', async () => {
    mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/leads/counts`]: {
        body: {
          byStatus: { new: 5, contacted: 0, qualified: 0, booked: 0, won: 0, lost: 0 },
          unassignedOpen: 1,
          pendingDuplicates: 0,
        },
      },
      [`${BASE}/conversations/counts`]: COUNTS,
      [`${BASE}/appointments`]: { body: { items: [visit] } },
      [`${BASE}/quotes`]: { body: { items: [] } },
    });
    const { container } = renderApp(`/t/${TENANT}`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByRole('link', { name: '5' })).toHaveAttribute(
      'href',
      `/t/${TENANT}/leads?status=new`,
    );
    expect(await main.findByRole('link', { name: '10:00 AM Casey Customer' })).toBeInTheDocument();
    expect(main.getByLabelText('Request form')).toHaveValue(
      `${window.location.origin}/r/acme-plumbing`,
    );
    expect(main.getByLabelText('Website chat')).toHaveValue(
      `${window.location.origin}/c/acme-plumbing`,
    );
    expect(await screen.findByRole('link', { name: /Inbox.*3 new/ })).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('shows a technician only their own visits', async () => {
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('technician') },
      [`${BASE}/appointments`]: { body: { items: [] } },
    });
    renderApp(`/t/${TENANT}`);
    expect(await screen.findByText('No visits today.')).toBeInTheDocument();
    expect(screen.queryByText('Waiting for you')).not.toBeInTheDocument();
    expect(screen.queryByText('Links for your customers')).not.toBeInTheDocument();
    expect(new Set(api.calls.map((call) => call.path))).toEqual(
      new Set(['/api/v1/auth/me', `${BASE}/appointments`]),
    );
  });
});

describe('the menu on a phone', () => {
  it('opens with a button and closes after a choice', async () => {
    mockApi({ '/api/v1/auth/me': { body: meAs('technician') } });
    renderApp('/account');
    const button = await screen.findByRole('button', { name: 'Menu' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(screen.getByRole('link', { name: 'Calendar' }));
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('a page that breaks', () => {
  it('offers to load it again', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const Broken = () => {
      throw new Error('chunk is gone');
    };
    render(
      <ErrorBoundary>
        <Broken />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('button', { name: 'Load the page again' })).toBeInTheDocument();
  });
});

describe('changing what was set up', () => {
  it('changes a price and keeps whether it is in use', async () => {
    const item = {
      id: id(5),
      serviceId: null,
      name: 'Call-out',
      kind: 'fixed',
      amountCents: 14950,
      maxAmountCents: null,
      unitLabel: null,
      taxable: false,
      active: false,
    };
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/price-items`]: { body: { items: [item], currency: 'USD' } },
      [`${BASE}/services`]: { body: { items: [] } },
      [`PUT ${BASE}/price-items/${item.id}`]: { body: item },
    });
    renderApp(`/t/${TENANT}/pricing`);
    await userEvent.click(await screen.findByRole('button', { name: 'Change Call-out' }));
    const amount = screen.getByLabelText(/^Amount/);
    expect(amount).toHaveValue('149.50');
    await userEvent.clear(amount);
    await userEvent.type(amount, '160');
    await userEvent.click(screen.getByRole('button', { name: 'Save price' }));
    await waitFor(() =>
      expect(api.calls.find((call) => call.method === 'PUT')?.body).toMatchObject({
        name: 'Call-out',
        amountCents: 16000,
        taxable: false,
        active: false,
      }),
    );
    expect(await screen.findByRole('button', { name: 'Add price' })).toBeInTheDocument();
  });

  it('changes the name and length of a service', async () => {
    const service = {
      id: id(6),
      key: 'leak',
      name: 'Leak repair',
      description: null,
      category: null,
      durationMinutes: 60,
      emergencyEligible: true,
      active: true,
      templateKey: null,
      questions: [],
    };
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/services`]: { body: { items: [service] } },
      [`${BASE}/templates`]: { body: { items: [] } },
      [`PATCH ${BASE}/services/${service.id}`]: { body: service },
    });
    renderApp(`/t/${TENANT}/services`);
    await userEvent.click(await screen.findByRole('button', { name: 'Change Leak repair' }));
    const length = screen.getByLabelText('Usual length (minutes)');
    await userEvent.clear(length);
    await userEvent.type(length, '90');
    await userEvent.click(screen.getByRole('button', { name: 'Save service' }));
    await waitFor(() =>
      expect(api.calls.find((call) => call.method === 'PATCH')?.body).toEqual({
        name: 'Leak repair',
        durationMinutes: 90,
        emergencyEligible: true,
      }),
    );
  });
});

describe('the list of quotes', () => {
  it('searches, and loads more on request', async () => {
    const quote = (n: number) => ({
      id: id(10 + n),
      number: n,
      status: 'sent',
      leadId: id(3),
      contactId: id(4),
      contactName: 'Casey Customer',
      currency: 'USD',
      version: 1,
      totalCents: 9000,
      needsApproval: false,
      approvedByName: null,
      sentAt: ISO,
      validUntil: null,
      decidedAt: null,
      declineReason: null,
      createdAt: ISO,
      updatedAt: ISO,
    });
    let page = 0;
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      [`${BASE}/quotes`]: () => ({
        body: { items: [quote((page += 1))], nextCursor: page === 1 ? 'next' : null },
      }),
    });
    renderApp(`/t/${TENANT}/quotes`);
    await userEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByRole('link', { name: 'Quote 2' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Quote 1' })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Customer or quote number'), 'casey');
    await userEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(api.calls.at(-1)?.query).toBe('q=casey'));
  });
});

describe('the platform console', () => {
  const admin = meAs('owner');
  const queue = {
    name: 'account.email',
    waiting: 0,
    active: 0,
    retrying: 0,
    failed: 0,
    completed: 4,
    dead: 2,
  };

  it('warns when the worker stopped, and puts dead jobs back', async () => {
    const api = mockApi({
      '/api/v1/auth/me': { body: { ...admin, user: { ...admin.user, isPlatformAdmin: true } } },
      [`${BASE}/conversations/counts`]: COUNTS,
      '/api/v1/platform/jobs': {
        body: { items: [queue], worker: { running: false, lastSeenAt: ISO } },
      },
      'POST /api/v1/platform/jobs/account.email/retry': { body: { retried: 2 } },
    });
    renderApp('/platform/jobs');
    expect(await screen.findByText('The worker is not running')).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole('button', { name: 'Try dead jobs again: account.email' }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Put back in the queue: 2.')).toBeInTheDocument();
    expect(api.calls.some((call) => call.method === 'POST')).toBe(true);
  });
});
