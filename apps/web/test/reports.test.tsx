import type { MeResponse, ReportSummary, TenantRole } from '@quotering/shared';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { formatDuration, formatRate, periodEnding } from '../src/pages/reports/ReportsPage';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const TECH = '01930000-0000-7000-8000-0000000000c1';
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
const me = (role: TenantRole) => ({ '/api/v1/auth/me': { body: meAs(role) } });

const emptySummary = (): ReportSummary => ({
  period: { from: '2026-11-18', to: '2026-12-17', timeZone: 'America/Chicago' },
  currency: 'USD',
  generatedAt: '2026-12-17T10:00:00.000Z',
  hasData: false,
  missedCalls: {
    calls: 0,
    answered: 0,
    missed: 0,
    replied: 0,
    recovered: 0,
    booked: 0,
    recoveryRate: null,
  },
  responseTime: { leads: 0, answered: 0, medianSeconds: null, p90Seconds: null },
  qualification: { leads: 0, count: 0, rate: null },
  booking: { leads: 0, count: 0, rate: null },
  quotes: { sent: 0, accepted: 0, declined: 0, expired: 0, waiting: 0, acceptanceRate: null },
  money: {
    pipeline: { cents: 0, count: 0 },
    booked: { cents: 0, count: 0 },
    completed: { cents: 0, count: 0 },
    paid: { cents: null, count: 0 },
  },
  sources: [],
  campaigns: [],
  lostReasons: [],
  visits: { visits: 0, completed: 0, noShows: 0, cancelled: 0, noShowRate: null },
  technicians: [],
  assistant: {
    turns: 0,
    applied: 0,
    safetyStops: 0,
    invalid: 0,
    errors: 0,
    discarded: 0,
    appliedRate: null,
    medianDurationMs: null,
    qualified: 0,
    handedOver: 0,
  },
});

const fullSummary = (): ReportSummary => ({
  ...emptySummary(),
  hasData: true,
  missedCalls: {
    calls: 12,
    answered: 4,
    missed: 8,
    replied: 7,
    recovered: 6,
    booked: 2,
    recoveryRate: 0.75,
  },
  responseTime: { leads: 10, answered: 9, medianSeconds: 95, p90Seconds: 5400 },
  qualification: { leads: 10, count: 4, rate: 0.4 },
  booking: { leads: 10, count: 3, rate: 0.3 },
  quotes: { sent: 5, accepted: 2, declined: 1, expired: 0, waiting: 2, acceptanceRate: 0.4 },
  money: {
    pipeline: { cents: 250_000, count: 2 },
    booked: { cents: 180_050, count: 1 },
    completed: { cents: 0, count: 0 },
    paid: { cents: null, count: 0 },
  },
  sources: [
    { source: 'phone', leads: 7, booked: 2 },
    { source: 'web_form', leads: 3, booked: 1 },
  ],
  lostReasons: [{ reason: 'Too expensive', count: 2 }],
  visits: { visits: 4, completed: 2, noShows: 1, cancelled: 1, noShowRate: 0.3333 },
  technicians: [
    {
      technicianId: TECH,
      name: 'Tessa Technician',
      scheduled: 0,
      completed: 2,
      noShows: 1,
      cancelled: 1,
      noShowRate: 0.3333,
    },
  ],
});

describe('figures on screen', () => {
  it('says that a rate is missing instead of showing zero', () => {
    expect(formatRate(null)).toBe('No data yet');
    expect(formatRate(0)).toBe('0%');
    expect(formatRate(0.75)).toBe('75%');
    expect(formatRate(0.3333)).toBe('33.3%');
    expect(formatRate(1)).toBe('100%');
  });

  it('writes a duration in the unit that fits', () => {
    expect(formatDuration(null)).toBe('No data yet');
    expect(formatDuration(45)).toBe('45 seconds');
    expect(formatDuration(95)).toBe('2 minutes');
    expect(formatDuration(5400)).toBe('1.5 hours');
  });

  it('counts a period back from today, today included', () => {
    const today = new Date(2026, 11, 17, 9, 30);
    expect(periodEnding(today, 1)).toEqual({ from: '2026-12-17', to: '2026-12-17' });
    expect(periodEnding(today, 7)).toEqual({ from: '2026-12-11', to: '2026-12-17' });
    expect(periodEnding(today, 30)).toEqual({ from: '2026-11-18', to: '2026-12-17' });
    expect(periodEnding(new Date(2026, 2, 1), 2)).toEqual({ from: '2026-02-28', to: '2026-03-01' });
  });
});

describe('reports', () => {
  it('shows an empty state, not a page of zeros, when nothing was recorded', async () => {
    mockApi({ ...me('owner'), [`${BASE}/reports/summary`]: { body: emptySummary() } });
    const { container } = renderApp(`/t/${TENANT}/reports`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText('Nothing to report yet')).toBeInTheDocument();
    expect(main.queryByText('0%')).not.toBeInTheDocument();
    expect(main.queryByText('Recovery rate')).not.toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('shows each figure with its name, and the four money figures apart', async () => {
    const api = mockApi({ ...me('owner'), [`${BASE}/reports/summary`]: { body: fullSummary() } });
    const { container } = renderApp(`/t/${TENANT}/reports`);
    const main = within(await screen.findByRole('main'));

    const rate = await main.findByText('Recovery rate');
    expect(rate.nextElementSibling).toHaveTextContent('75%');
    expect(main.getByText('Typical time to first reply').nextElementSibling).toHaveTextContent(
      '2 minutes',
    );
    expect(main.getByText('Got a reply').nextElementSibling).toHaveTextContent('9 of 10');
    expect(main.getByText('Acceptance rate').nextElementSibling).toHaveTextContent('40%');

    const waiting = within(main.getByRole('region', { name: 'Waiting for an answer' }));
    expect(waiting.getByText(/\$2,500\.00 from 2 quotes/)).toBeInTheDocument();
    expect(waiting.getByText(/Not income/)).toBeInTheDocument();
    const accepted = within(main.getByRole('region', { name: 'Accepted' }));
    expect(accepted.getByText(/\$1,800\.50 from 1 quote$/)).toBeInTheDocument();
    const completed = within(main.getByRole('region', { name: 'Work completed' }));
    expect(completed.getByText('None in this period')).toBeInTheDocument();
    const paid = within(main.getByRole('region', { name: 'Paid' }));
    expect(paid.getByText('Not known yet')).toBeInTheDocument();
    expect(paid.getByText(/unknown, not zero/)).toBeInTheDocument();
    expect(main.getByText(/never\s+added together/)).toBeInTheDocument();
    // No sum of them appears anywhere: 2,500.00 + 1,800.50.
    expect(main.queryByText(/4,300\.50/)).not.toBeInTheDocument();
    expect(main.queryByText(/total/i)).not.toBeInTheDocument();

    const sources = within(main.getByRole('table', { name: 'Where leads came from' }));
    expect(sources.getByRole('row', { name: /Phone call 7 2/ })).toBeInTheDocument();
    const technicians = within(main.getByRole('table', { name: 'Visits by technician' }));
    expect(
      technicians.getByRole('row', { name: /Tessa Technician 2 1 33.3% 1 0/ }),
    ).toBeInTheDocument();
    expect(main.getByRole('table', { name: 'Why leads were lost' })).toBeInTheDocument();
    // The assistant read nothing, so it has no card.
    expect(main.queryByText('Customer messages read')).not.toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);

    const call = api.calls.find((c) => c.path === `${BASE}/reports/summary`);
    expect(call?.query).toMatch(/^from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}$/);
  });

  it('asks again when another period is chosen, and offers the files for that period', async () => {
    const api = mockApi({ ...me('owner'), [`${BASE}/reports/summary`]: { body: fullSummary() } });
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/reports`);
    const main = within(await screen.findByRole('main'));
    await main.findByText('Recovery rate');
    const before = api.calls.filter((c) => c.path === `${BASE}/reports/summary`).at(-1)?.query;

    await user.selectOptions(main.getByLabelText('Period'), 'Last 7 days');
    await main.findByText('Recovery rate');
    const after = api.calls.filter((c) => c.path === `${BASE}/reports/summary`).at(-1)?.query;
    expect(after).not.toBe(before);
    expect(after).toBe(
      `from=${periodEnding(new Date(), 7).from}&to=${periodEnding(new Date(), 7).to}`,
    );

    const leads = main.getByRole('link', { name: 'Leads as a spreadsheet file (CSV)' });
    expect(leads).toHaveAttribute('href', `${BASE}/reports/export?dataset=leads&${after}`);
    expect(main.getByRole('link', { name: 'This summary as a PDF' })).toHaveAttribute(
      'href',
      `${BASE}/reports/summary.pdf?${after}`,
    );
    expect(main.getAllByRole('link', { name: /CSV/ })).toHaveLength(4);
  });

  it('lets an analyst read but not download', async () => {
    mockApi({ ...me('analyst'), [`${BASE}/reports/summary`]: { body: fullSummary() } });
    renderApp(`/t/${TENANT}/reports`);
    const main = within(await screen.findByRole('main'));
    await main.findByText('Recovery rate');
    expect(main.queryByRole('link', { name: /CSV/ })).not.toBeInTheDocument();
    expect(main.getByText(/cannot download/)).toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', {
        name: 'Reports',
      }),
    ).toBeInTheDocument();
  });

  it('is closed to a dispatcher, and says when the report cannot be loaded', async () => {
    mockApi(me('dispatcher'));
    const first = renderApp(`/t/${TENANT}/reports`);
    expect(await screen.findByText(/do not have access|not have permission/i)).toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Main' })).queryByRole('link', {
        name: 'Reports',
      }),
    ).not.toBeInTheDocument();
    first.unmount();

    mockApi({
      ...me('owner'),
      [`${BASE}/reports/summary`]: {
        status: 500,
        body: {
          error: { code: 'internal_error', message: 'Something went wrong', requestId: 'r1' },
        },
      },
    });
    renderApp(`/t/${TENANT}/reports`);
    expect(await screen.findByText('The report could not be loaded')).toBeInTheDocument();
  });
});
