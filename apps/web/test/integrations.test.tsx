import type { IntegrationConnection, MeResponse, TenantRole } from '@quotering/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const RECORD = '01930000-0000-7000-8000-0000000000d1';
const ENDPOINT = '01930000-0000-7000-8000-0000000000d2';
const KEY = '01930000-0000-7000-8000-0000000000d3';
const LEAD = '01930000-0000-7000-8000-0000000000d4';
const BASE = `/api/v1/t/${TENANT}`;
const ISO = '2026-12-01T10:00:00.000Z';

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

const connection = (overrides: Partial<IntegrationConnection> = {}): IntegrationConnection => ({
  provider: 'jobber',
  available: true,
  status: 'not_connected',
  account: null,
  connectedAt: null,
  connectedByName: null,
  capabilities: { clients: true, requests: true },
  lastSyncedAt: null,
  problem: null,
  pending: 0,
  failed: 0,
  ...overrides,
});

const routes = (role: TenantRole, overrides: Record<string, unknown> = {}) =>
  ({
    '/api/v1/auth/me': { body: meAs(role) },
    [`${BASE}/integrations`]: { body: { items: [connection()] } },
    [`${BASE}/integrations/sync-records`]: { body: { items: [] } },
    [`${BASE}/webhooks`]: { body: { items: [] } },
    [`${BASE}/api-keys`]: { body: { items: [] } },
    ...overrides,
  }) as never;

describe('integrations', () => {
  // Renders the whole screen and then runs the accessibility scan over it. Under a full
  // parallel run that can pass the default five seconds without anything being wrong.
  it('shows what is sent before anything is connected', { timeout: 20_000 }, async () => {
    mockApi(routes('owner'));
    const { container } = renderApp(`/t/${TENANT}/integrations`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByRole('button', { name: 'Connect Jobber' })).toBeInTheDocument();
    const mapping = within(main.getByRole('table', { name: 'What is sent to Jobber' }));
    expect(
      mapping.getByRole('row', { name: /Customer phone number Client phone/ }),
    ).toBeInTheDocument();
    expect(main.getByText('No addresses yet.')).toBeInTheDocument();
    expect(main.getByText('No keys yet.')).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('says when the server has no Jobber credentials', async () => {
    mockApi(
      routes('owner', {
        [`${BASE}/integrations`]: { body: { items: [connection({ available: false })] } },
      }),
    );
    renderApp(`/t/${TENANT}/integrations`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText(/not set up on this server/)).toBeInTheDocument();
    expect(main.queryByRole('button', { name: 'Connect Jobber' })).not.toBeInTheDocument();
  });

  it('shows a connection, its failures, and sends a failed lead again', async () => {
    const api = mockApi(
      routes('owner', {
        [`${BASE}/integrations`]: {
          body: {
            items: [
              connection({
                status: 'connected',
                account: 'Bright Plumbing',
                connectedAt: ISO,
                connectedByName: 'Olivia Owner',
                lastSyncedAt: ISO,
                failed: 1,
              }),
            ],
          },
        },
        [`${BASE}/integrations/sync-records`]: {
          body: {
            items: [
              {
                id: RECORD,
                provider: 'jobber',
                entity: 'lead',
                entityId: LEAD,
                label: 'Casey Customer',
                status: 'failed',
                hasExternalId: false,
                attempts: 2,
                lastError: 'Jobber did not accept the client (lastName)',
                updatedAt: ISO,
              },
            ],
          },
        },
        [`POST ${BASE}/integrations/sync-records/${RECORD}/retry`]: { body: { ok: true } },
      }),
    );
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/integrations?jobber=connected`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText(/Jobber is connected/)).toBeInTheDocument();
    expect(main.getByText('Bright Plumbing')).toBeInTheDocument();
    const copies = within(await main.findByRole('table', { name: 'Recent copies' }));
    expect(copies.getByText('Jobber did not accept the client (lastName)')).toBeInTheDocument();
    await user.click(copies.getByRole('button', { name: 'Send Casey Customer again' }));
    await waitFor(() =>
      expect(api.calls.some((c) => c.method === 'POST' && c.path.endsWith('/retry'))).toBe(true),
    );
  });

  it('warns when the connection stopped working', async () => {
    mockApi(
      routes('owner', {
        [`${BASE}/integrations`]: {
          body: {
            items: [
              connection({
                status: 'broken',
                problem: 'The connection stopped working. Connect again.',
              }),
            ],
          },
        },
      }),
    );
    renderApp(`/t/${TENANT}/integrations`);
    const main = within(await screen.findByRole('main'));
    expect(
      await main.findByText('The connection stopped working. Connect again.'),
    ).toBeInTheDocument();
    expect(main.getByRole('button', { name: 'Connect again' })).toBeInTheDocument();
  });

  it('adds a webhook address and shows its secret once', async () => {
    const api = mockApi(
      routes('owner', {
        [`POST ${BASE}/webhooks`]: {
          status: 201,
          body: {
            endpoint: {
              id: ENDPOINT,
              url: 'https://hooks.example.com/in',
              events: ['lead.created', 'quote.accepted'],
              active: true,
              createdAt: ISO,
              lastDeliveryAt: null,
              lastStatus: null,
            },
            secret: `whsec_${'s'.repeat(43)}`,
          },
        },
      }),
    );
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/integrations`);
    const main = within(await screen.findByRole('main'));
    await user.type(await main.findByLabelText('Address'), 'https://hooks.example.com/in');
    await user.click(main.getByLabelText('A customer accepts a quote'));
    await user.click(main.getByRole('button', { name: 'Add address' }));
    expect(await main.findByText(`whsec_${'s'.repeat(43)}`)).toBeInTheDocument();
    expect(main.getByText(/will not be shown again/)).toBeInTheDocument();
    const sent = api.calls.find((c) => c.method === 'POST' && c.path === `${BASE}/webhooks`);
    expect(sent?.body).toEqual({
      url: 'https://hooks.example.com/in',
      events: ['lead.created', 'quote.accepted'],
    });
  });

  it('makes an API key, shows it once, and lists only its start afterwards', async () => {
    const key = {
      id: KEY,
      name: 'Office server',
      prefix: 'qr_live_abcd',
      scopes: ['leads:read', 'leads:write'],
      createdAt: ISO,
      createdByName: 'Olivia Owner',
      lastUsedAt: null,
      revokedAt: null,
    };
    const api = mockApi(
      routes('owner', {
        [`POST ${BASE}/api-keys`]: {
          status: 201,
          body: { key, secret: `qr_live_abcd${'k'.repeat(39)}` },
        },
      }),
    );
    const user = userEvent.setup();
    renderApp(`/t/${TENANT}/integrations`);
    const main = within(await screen.findByRole('main'));
    await user.type(await main.findByLabelText('Key name'), 'Office server');
    await user.click(main.getByLabelText('Add leads'));
    await user.click(main.getByRole('button', { name: 'Make a key' }));
    expect(await main.findByText(`qr_live_abcd${'k'.repeat(39)}`)).toBeInTheDocument();
    const sent = api.calls.find((c) => c.method === 'POST' && c.path === `${BASE}/api-keys`);
    expect(sent?.body).toEqual({ name: 'Office server', scopes: ['leads:read', 'leads:write'] });
  });

  it('lets an office manager in and keeps other roles out', async () => {
    mockApi(routes('admin'));
    const first = renderApp(`/t/${TENANT}/integrations`);
    expect(await screen.findByRole('button', { name: 'Connect Jobber' })).toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', {
        name: 'Integrations',
      }),
    ).toBeInTheDocument();
    first.unmount();

    mockApi(routes('dispatcher'));
    renderApp(`/t/${TENANT}/integrations`);
    expect(await screen.findByText('You do not have access to this page')).toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Main' })).queryByRole('link', {
        name: 'Integrations',
      }),
    ).not.toBeInTheDocument();
  });
});
