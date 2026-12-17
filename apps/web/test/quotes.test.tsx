import type { MeResponse, TenantRole } from '@quotering/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { parseZones, zonesToText } from '../src/pages/setup/PricingRulesPage';
import { toLines, type LineRow } from '../src/pages/quotes/QuoteLines';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const LEAD = '01930000-0000-7000-8000-0000000000b2';
const CONTACT = '01930000-0000-7000-8000-0000000000b3';
const QUOTE = '01930000-0000-7000-8000-0000000000b4';
const PRICE = '01930000-0000-7000-8000-0000000000b5';
const ESTIMATE = '01930000-0000-7000-8000-0000000000b6';
const ITEM = '01930000-0000-7000-8000-0000000000b7';
const ISO = '2026-12-01T10:00:00.000Z';
const BASE = `/api/v1/t/${TENANT}`;
const TOKEN = 'a'.repeat(43);
const PUBLIC = '/api/v1/public/b/acme-plumbing';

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
const refusal = (status: number, code: string, message: string) => ({
  status,
  body: { error: { code, message, requestId: 'r1' } },
});

const rules = (overrides: Record<string, unknown> = {}) => ({
  laborRateCents: 9000,
  calloutFeeCents: 5000,
  minimumChargeCents: 0,
  complexityPercent: { simple: 100, standard: 100, complex: 125 },
  zones: [{ name: 'City', prefixes: ['100', '101'], adjustmentPercent: 10 }],
  unknownZone: 'base',
  emergencyPercent: 50,
  taxRateBps: 825,
  startingAtSpreadPercent: 25,
  approvalThresholdCents: null,
  quoteValidDays: 30,
  followUpAfterDays: 3,
  ...overrides,
});
const rulesVersion = (version = 2, overrides: Record<string, unknown> = {}) => ({
  version,
  rules: rules(overrides),
  currency: 'USD',
  savedAt: version === 0 ? null : ISO,
  savedByName: version === 0 ? null : 'Olivia Owner',
});
const priceItems = {
  currency: 'USD',
  items: [
    {
      id: PRICE,
      serviceId: null,
      name: 'Tap repair',
      kind: 'fixed',
      amountCents: 12_000,
      maxAmountCents: null,
      unitLabel: null,
      taxable: true,
      active: true,
    },
  ],
};
const aQuote = (overrides: Record<string, unknown> = {}) => ({
  id: QUOTE,
  number: 7,
  status: 'draft',
  leadId: LEAD,
  contactId: CONTACT,
  contactName: 'Casey Customer',
  currency: 'USD',
  version: 1,
  totalCents: 12_990,
  needsApproval: false,
  approvedByName: null,
  sentAt: null,
  validUntil: null,
  decidedAt: null,
  declineReason: null,
  createdAt: ISO,
  updatedAt: ISO,
  ...overrides,
});
const aVersion = (version = 1, overrides: Record<string, unknown> = {}) => ({
  version,
  lines: [
    {
      description: 'Replace kitchen tap',
      quantity: 1,
      unitAmountCents: 12_000,
      taxable: true,
      totalCents: 12_000,
    },
  ],
  notes: 'Includes fittings.',
  subtotalCents: 12_000,
  taxRateBps: 825,
  taxCents: 990,
  totalCents: 12_990,
  rulesVersion: 2,
  createdAt: ISO,
  createdByName: 'Olivia Owner',
  ...overrides,
});
const aDetail = (quote: Record<string, unknown> = {}, versions = [aVersion()]) => ({
  quote: aQuote(quote),
  versions,
});
const anEstimate = (overrides: Record<string, unknown> = {}) => ({
  id: ESTIMATE,
  leadId: LEAD,
  indicative: true,
  notice:
    'Indicative price. It can change after an inspection; the price is fixed only in a written quote.',
  outcome: 'range',
  reasons: [],
  rulesVersion: 2,
  currency: 'USD',
  zone: 'City',
  lowCents: 13_200,
  highCents: 16_500,
  taxLowCents: 1089,
  taxHighCents: 1361,
  totalLowCents: 14_289,
  totalHighCents: 17_861,
  minimumApplied: false,
  breakdown: [{ label: 'Tap repair', lowCents: 13_200, highCents: 16_500 }],
  createdAt: ISO,
  createdByName: 'Olivia Owner',
  ...overrides,
});
const publicQuote = (overrides: Record<string, unknown> = {}) => ({
  businessName: 'Acme Plumbing',
  number: 7,
  status: 'sent',
  customerName: 'Casey Customer',
  currency: 'USD',
  lines: aVersion().lines,
  notes: 'Includes fittings.',
  subtotalCents: 12_000,
  taxCents: 990,
  totalCents: 12_990,
  validUntil: '2099-01-31T10:00:00.000Z',
  ...overrides,
});
const evidenceItem = (overrides: Record<string, unknown> = {}) => ({
  id: ITEM,
  leadId: LEAD,
  kind: 'image',
  contentType: 'image/jpeg',
  sizeBytes: 204_800,
  width: 1600,
  height: 1200,
  originalName: 'heater.jpg',
  source: 'customer_link',
  needsRetake: false,
  analysisStatus: 'done',
  analysis: {
    quality: 'good',
    observations: [
      { kind: 'visible_condition', text: 'Staining below the valve', certainty: 'possible' },
    ],
    equipment: { type: 'Water heater', brand: 'Acme', model: null },
    summary: 'A water heater with staining underneath.',
  },
  reviewStatus: 'not_reviewed',
  reviewed: null,
  reviewNote: null,
  reviewedByName: null,
  reviewedAt: null,
  url: `https://api.example.test/api/v1/files/${TENANT}/${ITEM}?exp=1&sig=abcdefghijklmnopqrstuv`,
  deletedAt: null,
  createdAt: ISO,
  ...overrides,
});
const leadDetail = {
  lead: {
    id: LEAD,
    contactId: CONTACT,
    contactName: 'Casey Customer',
    status: 'qualified',
    source: 'web_form',
    serviceId: null,
    serviceName: null,
    message: 'Water heater is leaking.',
    postalCode: '10001',
    inServiceArea: true,
    assignedMembershipId: null,
    assignedName: null,
    lostReason: null,
    referredBy: null,
    utm: { source: null, medium: null, campaign: null, term: null, content: null },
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
};

describe('typed values', () => {
  it('reads zones from one line each, and says which line is wrong', () => {
    expect(parseZones('City | 100, 101 | 10\n\n Outskirts|2|-5 ')).toEqual({
      zones: [
        { name: 'City', prefixes: ['100', '101'], adjustmentPercent: 10 },
        { name: 'Outskirts', prefixes: ['2'], adjustmentPercent: -5 },
      ],
    });
    expect(parseZones('')).toEqual({ zones: [] });
    expect(parseZones('City | 100')).toEqual({ badLine: 'City | 100' });
    expect(parseZones('City | 100 | ten')).toEqual({ badLine: 'City | 100 | ten' });
    expect(zonesToText(rules().zones as never)).toBe('City | 100, 101 | 10');
  });

  it('turns typed lines into exact cents, and names the line that is not ready', () => {
    const row = (overrides: Partial<LineRow>): LineRow => ({
      key: Math.random(),
      description: 'Pipe',
      quantity: '2.5',
      amount: '19.99',
      taxable: true,
      ...overrides,
    });
    expect(toLines([row({}), row({ description: '', amount: '' })])).toEqual({
      lines: [{ description: 'Pipe', quantity: 2.5, unitAmountCents: 1999, taxable: true }],
    });
    expect(toLines([row({ description: '', amount: '' })])).toEqual({
      problem: 'Add at least one line.',
    });
    expect(toLines([row({ amount: '19.999' })])).toMatchObject({
      problem: expect.stringContaining('Line 1') as unknown,
    });
    expect(toLines([row({}), row({ quantity: '0' })])).toMatchObject({
      problem: 'Line 2: use a quantity above zero.',
    });
    expect(toLines([row({ description: 'x' })])).toMatchObject({
      problem: 'Line 1: describe the work.',
    });
  });
});

describe('pricing rules', () => {
  const routes = (role: TenantRole, extra: Record<string, unknown> = {}) =>
    ({
      ...me(role),
      [`${BASE}/pricing-rules`]: { body: rulesVersion() },
      [`${BASE}/pricing-rules/versions`]: {
        body: {
          items: [
            { version: 2, savedAt: ISO, savedByName: 'Olivia Owner' },
            { version: 1, savedAt: ISO, savedByName: null },
          ],
        },
      },
      ...extra,
    }) as never;

  it('shows the current rules and saves them as exact amounts', async () => {
    const api = mockApi(
      routes('owner', {
        [`PUT ${BASE}/pricing-rules`]: { body: rulesVersion(3, { minimumChargeCents: 9550 }) },
      }),
    );
    const user = userEvent.setup();
    const { container } = renderApp(`/t/${TENANT}/pricing-rules`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByLabelText('Labour rate per hour')).toHaveValue('90.00');
    expect(main.getByLabelText('Tax rate (%)')).toHaveValue('8.25');
    expect(main.getByLabelText('Pricing zones')).toHaveValue('City | 100, 101 | 10');
    expect(main.getByText(/Amounts are in USD/)).toHaveTextContent(/^Version 2, saved/);
    expect(main.getAllByRole('listitem')).toHaveLength(2);
    expect(await accessibilityViolations(container)).toEqual([]);

    const minimum = main.getByLabelText('Minimum charge');
    await user.clear(minimum);
    await user.type(minimum, '95.5');
    await user.clear(main.getByLabelText('Quotes above this total need approval'));
    await user.click(main.getByRole('button', { name: 'Save pricing rules' }));
    expect(await main.findByText('Saved.')).toBeInTheDocument();
    const sent = api.calls.find((call) => call.method === 'PUT')?.body;
    expect(sent).toEqual(rules({ minimumChargeCents: 9550 }));
    expect(main.getByText(/Amounts are in USD/)).toHaveTextContent(/^Version 3, saved/);
  });

  it('does not send an amount or a zone it cannot read', async () => {
    const api = mockApi(routes('admin'));
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/pricing-rules`);
    const main = within(await screen.findByRole('main'));
    const callout = await main.findByLabelText('Call-out fee');
    await user.clear(callout);
    await user.type(callout, 'fifty');
    await user.click(main.getByRole('button', { name: 'Save pricing rules' }));
    expect(await main.findByText(/Write amounts as plain numbers/)).toBeInTheDocument();
    await user.clear(callout);
    await user.type(callout, '50');
    await user.type(main.getByLabelText('Pricing zones'), '{enter}North 200 5');
    await user.click(main.getByRole('button', { name: 'Save pricing rules' }));
    expect(await main.findByText(/could not be read: "North 200 5"/)).toBeInTheDocument();
    expect(api.calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it('shows what the server refused, and is closed to a role without access', async () => {
    mockApi(
      routes('owner', {
        [`PUT ${BASE}/pricing-rules`]: refusal(
          400,
          'validation_failed',
          'A postal code start can be in only one zone',
        ),
      }),
    );
    const user = userEvent.setup();
    const first = renderApp(`/t/${TENANT}/pricing-rules`);
    await user.click(await screen.findByRole('button', { name: 'Save pricing rules' }));
    expect(
      await screen.findByText('A postal code start can be in only one zone'),
    ).toBeInTheDocument();
    first.unmount();

    const api = mockApi(routes('dispatcher'));
    renderApp(`/t/${TENANT}/pricing-rules`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(api.calls.some((call) => call.path === `${BASE}/pricing-rules`)).toBe(false);
  });
});

describe('quotes', () => {
  it('lists quotes and filters by status', async () => {
    const api = mockApi({
      ...me('dispatcher'),
      [`${BASE}/quotes`]: {
        body: { items: [aQuote(), aQuote({ id: ESTIMATE, number: 8, status: 'accepted' })] },
      },
    });
    const user = userEvent.setup();
    const { container } = renderApp(`/t/${TENANT}/quotes`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByRole('link', { name: 'Quote 7' })).toHaveAttribute(
      'href',
      `/t/${TENANT}/quotes/${QUOTE}`,
    );
    expect(main.getAllByText('$129.90')).toHaveLength(2);
    expect(main.getByText('Accepted', { selector: '.qr-badge' })).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
    await user.selectOptions(main.getByLabelText('Show'), 'sent');
    await waitFor(() => expect(api.calls.at(-1)?.query).toBe('status=sent'));
  });

  it('is not offered to a technician', async () => {
    const api = mockApi({ ...me('technician') });
    renderApp(`/t/${TENANT}/quotes`);
    expect(await screen.findByText(/do not have access/i)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Quotes' })).toBeNull();
    expect(api.calls.some((call) => call.path === `${BASE}/quotes`)).toBe(false);
  });

  it('works out an indicative estimate and saves a draft once', async () => {
    const api = mockApi({
      ...me('owner'),
      [`${BASE}/price-items`]: { body: priceItems },
      [`POST ${BASE}/estimates`]: { status: 201, body: anEstimate() },
      [`POST ${BASE}/quotes`]: { status: 201, body: aDetail() },
      [`${BASE}/quotes/${QUOTE}`]: { body: aDetail() },
    });
    const user = userEvent.setup();
    const { container } = renderApp(`/t/${TENANT}/quotes/new?leadId=${LEAD}`);
    const main = within(await screen.findByRole('main'));
    await user.type(await main.findByLabelText('Tap repair (Fixed price)'), '1');
    await user.click(main.getByLabelText('Emergency call-out'));
    await user.click(main.getByRole('button', { name: 'Work out the estimate' }));
    expect(await main.findByText('$142.89 to $178.61')).toBeInTheDocument();
    expect(
      main.getByText(/Indicative price\. It can change after an inspection/),
    ).toBeInTheDocument();
    expect(api.calls.find((call) => call.path === `${BASE}/estimates`)?.body).toEqual({
      leadId: LEAD,
      lines: [{ priceItemId: PRICE, quantity: 1 }],
      laborMinutes: 0,
      materialsCents: 0,
      complexity: 'standard',
      isEmergency: true,
      ignoreMissingAnswers: false,
    });
    expect(await accessibilityViolations(container)).toEqual([]);

    // Nothing typed yet: no request is made.
    await user.click(main.getByRole('button', { name: 'Save as a draft' }));
    expect(await main.findByText('Add at least one line.')).toBeInTheDocument();
    await user.selectOptions(main.getByLabelText('Add a line from the pricebook'), PRICE);
    expect(main.getByLabelText('Work or item')).toHaveValue('Tap repair');
    expect(main.getByLabelText('Price each')).toHaveValue('120.00');
    await user.type(main.getByLabelText('Note for the customer'), 'Includes fittings.');
    await user.click(main.getByRole('button', { name: 'Save as a draft' }));

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Quote 7 for Casey Customer' }),
    ).toBeInTheDocument();
    const created = api.calls.filter((call) => call.path === `${BASE}/quotes`);
    expect(created).toHaveLength(1);
    expect(created[0]?.body).toMatchObject({
      leadId: LEAD,
      lines: [{ description: 'Tap repair', quantity: 1, unitAmountCents: 12_000, taxable: true }],
      notes: 'Includes fittings.',
      estimateId: ESTIMATE,
    });
    expect((created[0]?.body as { idempotencyKey: string }).idempotencyKey).toMatch(
      /^quote_[0-9a-f]{32}$/,
    );
  });

  it('says why there is no price when the job needs an inspection', async () => {
    mockApi({
      ...me('owner'),
      [`${BASE}/price-items`]: { body: priceItems },
      [`POST ${BASE}/estimates`]: {
        status: 201,
        body: anEstimate({
          outcome: 'needs_inspection',
          reasons: ['missing_answers', 'unknown_zone'],
          lowCents: null,
          highCents: null,
          taxLowCents: null,
          taxHighCents: null,
          totalLowCents: null,
          totalHighCents: null,
          breakdown: [],
          zone: null,
        }),
      },
    });
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/quotes/new?leadId=${LEAD}`);
    await user.click(await screen.findByRole('button', { name: 'Work out the estimate' }));
    expect(
      await screen.findByText('No price yet: this job needs an inspection'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Required questions about the job are not answered yet'),
    ).toBeInTheDocument();
    expect(screen.getByText('The postal code is outside the pricing zones')).toBeInTheDocument();
  });

  it('asks for a lead when none is named', async () => {
    mockApi({ ...me('owner') });
    renderApp(`/t/${TENANT}/quotes/new`);
    expect(await screen.findByText('Choose a lead first')).toBeInTheDocument();
  });

  it('sends a quote and shows the link once, with how the text went', async () => {
    const api = mockApi({
      ...me('dispatcher'),
      [`${BASE}/quotes/${QUOTE}`]: { body: aDetail() },
      [`POST ${BASE}/quotes/${QUOTE}/send`]: {
        body: {
          quote: aQuote({ status: 'sent', sentAt: ISO, validUntil: '2099-01-31T10:00:00.000Z' }),
          link: `https://app.example.test/q/acme-plumbing/${TOKEN}`,
          delivery: 'blocked',
          blockedReason: 'no_consent',
        },
      },
    });
    const user = userEvent.setup();
    const { container } = renderApp(`/t/${TENANT}/quotes/${QUOTE}`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText('Replace kitchen tap')).toBeInTheDocument();
    expect(main.getByText('$129.90', { selector: 'strong' })).toBeInTheDocument();
    expect(main.queryByRole('button', { name: 'Approve this quote' })).toBeNull();
    expect(await accessibilityViolations(container)).toEqual([]);

    await user.click(main.getByRole('button', { name: 'Send to the customer' }));
    expect(api.calls.some((call) => call.method === 'POST')).toBe(false);
    await user.click(await main.findByRole('button', { name: 'Send' }));
    expect(await main.findByText('The quote is sent')).toBeInTheDocument();
    expect(main.getByText(`https://app.example.test/q/acme-plumbing/${TOKEN}`)).toBeInTheDocument();
    expect(main.getByText(/No text was sent: the customer has not agreed/)).toBeInTheDocument();
  });

  it('holds a quote above the limit until someone with the right approves it', async () => {
    const routes = (role: TenantRole) => ({
      ...me(role),
      [`${BASE}/quotes/${QUOTE}`]: { body: aDetail({ needsApproval: true }) },
      [`POST ${BASE}/quotes/${QUOTE}/request-approval`]: {
        body: aDetail({ needsApproval: true, status: 'pending_approval' }),
      },
      [`POST ${BASE}/quotes/${QUOTE}/approve`]: {
        body: aDetail({ status: 'approved', approvedByName: 'Olivia Owner' }),
      },
    });
    mockApi(routes('dispatcher'));
    const user = userEvent.setup();
    const first = renderApp(`/t/${TENANT}/quotes/${QUOTE}`);
    expect(
      await screen.findByText('This quote needs approval before it can be sent'),
    ).toBeInTheDocument();
    expect(screen.getByText(/An owner or admin can approve it/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send to the customer' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve this quote' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Ask for approval' }));
    expect(
      await screen.findByText('Waiting for approval', { selector: '.qr-badge' }),
    ).toBeInTheDocument();
    first.unmount();

    mockApi(routes('owner'));
    renderApp(`/t/${TENANT}/quotes/${QUOTE}`);
    await user.click(await screen.findByRole('button', { name: 'Approve this quote' }));
    expect(await screen.findByRole('button', { name: 'Send to the customer' })).toBeInTheDocument();
    expect(screen.getByText(/Approved by Olivia Owner/)).toBeInTheDocument();
  });

  it('changes a quote into a new version and keeps the old one to read', async () => {
    const second = aVersion(2, {
      lines: [
        {
          description: 'Replace both taps',
          quantity: 2,
          unitAmountCents: 9000,
          taxable: true,
          totalCents: 18_000,
        },
      ],
      subtotalCents: 18_000,
      taxCents: 1485,
      totalCents: 19_485,
    });
    const api = mockApi({
      ...me('owner'),
      [`${BASE}/price-items`]: { body: priceItems },
      [`${BASE}/quotes/${QUOTE}`]: { body: aDetail() },
      [`PUT ${BASE}/quotes/${QUOTE}`]: {
        body: aDetail({ version: 2, totalCents: 19_485 }, [second, aVersion()]),
      },
    });
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/quotes/${QUOTE}`);
    const main = within(await screen.findByRole('main'));
    await user.click(await main.findByRole('button', { name: 'Change the quote' }));
    const description = main.getByLabelText('Work or item');
    expect(description).toHaveValue('Replace kitchen tap');
    await user.clear(description);
    await user.type(description, 'Replace both taps');
    await user.clear(main.getByLabelText('Quantity'));
    await user.type(main.getByLabelText('Quantity'), '2');
    await user.clear(main.getByLabelText('Price each'));
    await user.type(main.getByLabelText('Price each'), '90');
    await user.click(main.getByRole('button', { name: 'Save as a new version' }));

    expect(await main.findByText(/Version 1: \$129\.90/)).toBeInTheDocument();
    expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({
      lines: [
        { description: 'Replace both taps', quantity: 2, unitAmountCents: 9000, taxable: true },
      ],
      notes: 'Includes fittings.',
    });
    expect(main.getByText('$194.85', { selector: 'strong' })).toBeInTheDocument();
  });

  it('offers nothing more once the customer has accepted', async () => {
    mockApi({
      ...me('owner'),
      [`${BASE}/quotes/${QUOTE}`]: {
        body: aDetail({ status: 'accepted', sentAt: ISO, validUntil: ISO, decidedAt: ISO }),
      },
    });
    renderApp(`/t/${TENANT}/quotes/${QUOTE}`);
    expect(await screen.findByText('Accepted', { selector: '.qr-badge' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change the quote' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Send/ })).toBeNull();
  });
});

describe('the customer’s quote page', () => {
  const path = `/q/acme-plumbing/${TOKEN}`;

  it('shows the quote without an account and records an acceptance', async () => {
    const api = mockApi({
      [`${PUBLIC}/quote`]: { body: publicQuote() },
      [`POST ${PUBLIC}/quote/decision`]: { body: publicQuote({ status: 'accepted' }) },
    });
    const user = userEvent.setup();
    const { container } = renderApp(path);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Quote 7 from Acme Plumbing' }),
    ).toBeInTheDocument();
    expect(screen.getByText('$129.90', { selector: 'strong' })).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
    // The link's secret goes in a header, not in the address the API is asked at.
    expect(api.calls[0]).toMatchObject({ path: `${PUBLIC}/quote`, query: '' });
    expect(api.calls[0]?.headers['x-link-token']).toBe(TOKEN);
    expect(api.calls.some((call) => call.path === '/api/v1/auth/me')).toBe(false);

    await user.click(screen.getByRole('button', { name: 'Accept this quote' }));
    expect(await screen.findByText('You accepted this quote')).toBeInTheDocument();
    expect(api.calls.at(-1)?.body).toEqual({ decision: 'accept' });
    expect(screen.queryByRole('button', { name: 'Accept this quote' })).toBeNull();
  });

  it('takes a decline with an optional reason', async () => {
    const api = mockApi({
      [`${PUBLIC}/quote`]: { body: publicQuote() },
      [`POST ${PUBLIC}/quote/decision`]: { body: publicQuote({ status: 'rejected' }) },
    });
    const user = userEvent.setup();
    renderApp(path);
    await user.click(await screen.findByRole('button', { name: 'Decline' }));
    await user.type(screen.getByLabelText('Why are you declining? (optional)'), 'Too expensive');
    await user.click(screen.getByRole('button', { name: 'Decline the quote' }));
    expect(await screen.findByText('You declined this quote')).toBeInTheDocument();
    expect(api.calls.at(-1)?.body).toEqual({ decision: 'reject', reason: 'Too expensive' });
  });

  it('offers no answer for a quote that has run out, and explains a dead link', async () => {
    mockApi({ [`${PUBLIC}/quote`]: { body: publicQuote({ status: 'expired' }) } });
    const first = renderApp(path);
    expect(await screen.findByText('This quote has run out')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept this quote' })).toBeNull();
    first.unmount();

    mockApi({ [`${PUBLIC}/quote`]: refusal(404, 'not_found', 'Quote not found') });
    renderApp(path);
    expect(await screen.findByText('This link does not work any more')).toBeInTheDocument();
  });
});

describe('photos and videos', () => {
  const leadRoutes = (role: TenantRole, items: unknown[], extra: Record<string, unknown> = {}) =>
    ({
      ...me(role),
      [`${BASE}/leads/${LEAD}`]: { body: leadDetail },
      [`${BASE}/members`]: { body: { items: [] } },
      [`${BASE}/leads/${LEAD}/evidence`]: { body: { items } },
      ...extra,
    }) as never;
  const photo = () =>
    new File([new Uint8Array([0xff, 0xd8, 0xff])], 'heater.jpg', { type: 'image/jpeg' });

  it('shows what a model reported as unconfirmed, and lets an owner review it', async () => {
    const api = mockApi(
      leadRoutes('owner', [evidenceItem()], {
        [`PUT ${BASE}/evidence/${ITEM}/review`]: { body: evidenceItem() },
      }),
    );
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    expect(await screen.findByText('Possible observations, not confirmed')).toBeInTheDocument();
    expect(screen.getByText('A water heater with staining underneath.')).toBeInTheDocument();
    expect(screen.getByText(/It is not a diagnosis and nobody has checked it/)).toBeInTheDocument();
    expect(screen.getByText('From the customer')).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /heater\.jpg, added/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Review' }));
    const summary = screen.getByLabelText('What the photo shows');
    await user.clear(summary);
    await user.type(summary, 'Water heater, rust staining under the relief valve.');
    await user.click(screen.getByRole('button', { name: 'Save the review' }));
    await waitFor(() =>
      expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({
        reviewed: {
          ...evidenceItem().analysis,
          summary: 'Water heater, rust staining under the relief valve.',
        },
        note: null,
      }),
    );
  });

  it('shows a confirmed reading as confirmed, and a retake request', async () => {
    mockApi(
      leadRoutes('dispatcher', [
        evidenceItem({
          reviewStatus: 'reviewed',
          reviewed: { ...evidenceItem().analysis, summary: 'Rust under the relief valve.' },
          reviewedByName: 'Olivia Owner',
          reviewedAt: ISO,
          needsRetake: true,
        }),
      ]),
    );
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    expect(await screen.findByText('What it shows, confirmed by Olivia Owner')).toBeInTheDocument();
    expect(screen.getByText('Rust under the relief valve.')).toBeInTheDocument();
    expect(screen.getByText('Another photo is needed')).toBeInTheDocument();
    expect(screen.queryByText('Possible observations, not confirmed')).toBeNull();
    // A dispatcher sees the reading but cannot review or remove.
    expect(screen.queryByRole('button', { name: 'Change the review' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('uploads a chosen file as it is and shows what the server refused', async () => {
    const api = mockApi(
      leadRoutes('dispatcher', [], {
        [`POST ${BASE}/leads/${LEAD}/evidence`]: refusal(
          422,
          'rule_violation',
          'The file is not the kind of file its name says it is.',
        ),
      }),
    );
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    await user.upload(await screen.findByLabelText('Add a photo or video'), photo());
    expect(
      await screen.findByText('The file is not the kind of file its name says it is.'),
    ).toBeInTheDocument();
    const sent = api.calls.find((call) => call.method === 'POST');
    expect(sent?.headers).toMatchObject({
      'content-type': 'image/jpeg',
      'x-file-name': 'heater.jpg',
      'x-quotering-csrf': '1',
    });
  });

  it('makes an upload link and says when no text went out', async () => {
    const api = mockApi(
      leadRoutes('dispatcher', [], {
        [`POST ${BASE}/evidence-requests`]: {
          status: 201,
          body: {
            link: `https://app.example.test/u/acme-plumbing/${TOKEN}`,
            expiresAt: '2099-01-08T10:00:00.000Z',
            delivery: 'blocked',
            blockedReason: 'no_consent',
          },
        },
      }),
    );
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/leads/${LEAD}`);
    await user.type(
      await screen.findByLabelText('Ask the customer for photos'),
      'The label on the side',
    );
    await user.click(screen.getByRole('button', { name: 'Make an upload link' }));
    expect(await screen.findByText('The upload link is ready')).toBeInTheDocument();
    expect(screen.getByText(/No text was sent/)).toBeInTheDocument();
    expect(
      screen.getByText(`https://app.example.test/u/acme-plumbing/${TOKEN}`),
    ).toBeInTheDocument();
    expect(api.calls.find((call) => call.path === `${BASE}/evidence-requests`)?.body).toEqual({
      leadId: LEAD,
      note: 'The label on the side',
    });
  });

  it('lets a customer send photos through their link, and asks for a better one', async () => {
    const api = mockApi({
      [`${PUBLIC}/upload`]: {
        body: {
          businessName: 'Acme Plumbing',
          note: 'The label on the side of the heater.',
          remaining: 2,
          expiresAt: '2099-01-08T10:00:00.000Z',
        },
      },
      [`POST ${PUBLIC}/upload`]: {
        status: 201,
        body: { received: true, remaining: 1, needsRetake: true },
      },
    });
    const user = userEvent.setup();
    const { container } = renderApp(`/u/acme-plumbing/${TOKEN}`);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Send photos to Acme Plumbing' }),
    ).toBeInTheDocument();
    expect(screen.getByText('The label on the side of the heater.')).toBeInTheDocument();
    expect(screen.getByText(/You can send 2 more/)).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);

    await user.upload(screen.getByLabelText('Choose a photo or video'), photo());
    expect(await screen.findByText(/too small to make out/)).toBeInTheDocument();
    expect(screen.getByText(/You can send 1 more/)).toBeInTheDocument();
    const sent = api.calls.find((call) => call.method === 'POST');
    expect(sent?.headers['x-link-token']).toBe(TOKEN);
    expect(sent?.path).toBe(`${PUBLIC}/upload`);
  });

  it('closes the upload page when the link is full or dead', async () => {
    mockApi({
      [`${PUBLIC}/upload`]: {
        body: {
          businessName: 'Acme Plumbing',
          note: null,
          remaining: 0,
          expiresAt: '2099-01-08T10:00:00.000Z',
        },
      },
    });
    const first = renderApp(`/u/acme-plumbing/${TOKEN}`);
    expect(await screen.findByText(/has taken all the files it can/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Choose a photo or video')).toBeNull();
    first.unmount();

    mockApi({ [`${PUBLIC}/upload`]: refusal(404, 'not_found', 'Page not found') });
    renderApp(`/u/acme-plumbing/${TOKEN}`);
    expect(await screen.findByText('This link does not work any more')).toBeInTheDocument();
  });
});
