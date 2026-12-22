import type { MeResponse, TenantRole } from '@quotering/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const OTHER_TENANT = '01930000-0000-7000-8000-00000000000b';
const USER = '01930000-0000-7000-8000-000000000001';
const MEMBER = '01930000-0000-7000-8000-000000000002';
const ISO = '2026-12-01T10:00:00.000Z';

function meAs(role: TenantRole, overrides: Partial<MeResponse['user']> = {}): MeResponse {
  return {
    user: {
      id: USER,
      email: 'olivia@example.test',
      name: 'Olivia Owner',
      emailVerified: true,
      isPlatformAdmin: false,
      ...overrides,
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
const signedOut = {
  status: 401,
  body: { error: { code: 'unauthenticated', message: 'Sign in to continue', requestId: 'r1' } },
};
const member = (id: string, userId: string, name: string, role: TenantRole) => ({
  id,
  userId,
  name,
  email: `${name.split(' ')[0]?.toLowerCase()}@example.test`,
  role,
  status: 'active',
  joinedAt: ISO,
});

describe('signing in', () => {
  it('sends a signed-out visitor to sign-in', async () => {
    mockApi({ '/api/v1/auth/me': signedOut });
    renderApp(`/t/${TENANT}/team`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in' })).toBeInTheDocument();
  });

  it('signs in and returns to the page that was asked for', async () => {
    let signedIn = false;
    const api = mockApi({
      '/api/v1/auth/me': () => (signedIn ? { body: meAs('owner') } : signedOut),
      'POST /api/v1/auth/login': () => {
        signedIn = true;
        return { body: meAs('owner') };
      },
      [`/api/v1/t/${TENANT}/members`]: {
        body: { items: [member(MEMBER, USER, 'Olivia Owner', 'owner')] },
      },
      [`/api/v1/t/${TENANT}/invitations`]: { body: { items: [] } },
    });
    renderApp(`/t/${TENANT}/team`);

    await userEvent.type(await screen.findByLabelText('Email'), 'olivia@example.test');
    await userEvent.type(screen.getByLabelText('Password'), 'correct horse battery staple');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findByRole('heading', { level: 1, name: 'Team' })).toBeInTheDocument();
    const login = api.calls.find((call) => call.path === '/api/v1/auth/login');
    expect(login?.body).toEqual({
      email: 'olivia@example.test',
      password: 'correct horse battery staple',
    });
    expect(login?.headers['x-quotering-csrf']).toBe('1');
  });

  it('shows the server message when sign-in fails and keeps the person on the form', async () => {
    mockApi({
      '/api/v1/auth/me': signedOut,
      'POST /api/v1/auth/login': {
        status: 401,
        body: {
          error: {
            code: 'unauthenticated',
            message: 'Email or password is incorrect',
            requestId: 'r2',
          },
        },
      },
    });
    renderApp('/login');
    await userEvent.type(await screen.findByLabelText('Email'), 'olivia@example.test');
    await userEvent.type(screen.getByLabelText('Password'), 'nope');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Email or password is incorrect');
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in' })).toBeInTheDocument();
  });

  it('never stores anything about the session in browser storage', async () => {
    mockApi({
      '/api/v1/auth/me': signedOut,
      'POST /api/v1/auth/login': { body: meAs('technician') },
    });
    renderApp('/login');
    await userEvent.type(await screen.findByLabelText('Email'), 'olivia@example.test');
    await userEvent.type(screen.getByLabelText('Password'), 'correct horse battery staple');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByRole('heading', { level: 1, name: 'Acme Plumbing' });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('has no automatically detectable accessibility problems on the sign-in page', async () => {
    mockApi({ '/api/v1/auth/me': signedOut });
    const { container } = renderApp('/login');
    await screen.findByRole('heading', { level: 1, name: 'Sign in' });
    expect(await accessibilityViolations(container)).toEqual([]);
  });
});

describe('registration', () => {
  it('shows each validation message next to its field', async () => {
    mockApi({
      '/api/v1/auth/me': signedOut,
      'POST /api/v1/auth/register': {
        status: 400,
        body: {
          error: {
            code: 'validation_failed',
            message: 'Choose a stronger password',
            details: [{ path: 'body/password', message: 'This password is too common' }],
            requestId: 'r3',
          },
        },
      },
    });
    renderApp('/register');
    await userEvent.type(await screen.findByLabelText('Your name'), 'Olivia');
    await userEvent.type(screen.getByLabelText('Business name'), 'Acme Plumbing');
    await userEvent.type(screen.getByLabelText('Work email'), 'olivia@example.test');
    await userEvent.type(screen.getByLabelText('Password'), 'Password!2026');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));

    const password = await screen.findByLabelText('Password');
    await waitFor(() => expect(password).toHaveAttribute('aria-invalid', 'true'));
    expect(password).toHaveAccessibleDescription(/This password is too common/);
  });
});

describe('password reset', () => {
  it('confirms the request without saying whether the account exists', async () => {
    mockApi({
      '/api/v1/auth/me': signedOut,
      'POST /api/v1/auth/password/forgot': { body: { ok: true } },
    });
    renderApp('/forgot-password');
    await userEvent.type(await screen.findByLabelText('Email'), 'someone@example.test');
    await userEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByText(/If an account exists for that address/)).toBeInTheDocument();
  });

  it('sends the token from the link with the new password', async () => {
    const token = 'reset-token-abcdefghijklmnopqrstuvwxyz';
    const api = mockApi({ 'POST /api/v1/auth/password/reset': { body: { ok: true } } });
    renderApp(`/reset-password?token=${token}`);
    await userEvent.type(await screen.findByLabelText('New password'), 'a brand new passphrase 9');
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText(/every device has been signed out/)).toBeInTheDocument();
    expect(api.calls[0]?.body).toEqual({ token, password: 'a brand new passphrase 9' });
  });

  it('explains a link that carries no token', () => {
    renderApp('/reset-password');
    expect(
      screen.getByRole('heading', { level: 1, name: 'This link is not valid' }),
    ).toBeInTheDocument();
  });
});

describe('invitations', () => {
  const token = 'invite-token-abcdefghijklmnopqrstuvwxyz';
  const preview = (accountExists: boolean) => ({
    body: {
      tenantName: 'Acme Plumbing',
      email: 'tariq@example.test',
      role: 'technician',
      accountExists,
    },
  });

  it('lets a new person create their account and join', async () => {
    let joined = false;
    const api = mockApi({
      '/api/v1/auth/me': () => (joined ? { body: meAs('technician') } : signedOut),
      'POST /api/v1/auth/invitations/preview': preview(false),
      'POST /api/v1/auth/invitations/accept': () => {
        joined = true;
        return { body: { tenantId: TENANT } };
      },
    });
    renderApp(`/invite?token=${token}`);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Join Acme Plumbing' }),
    ).toBeInTheDocument();
    expect(screen.getByText('Technician')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Your name'), 'Tariq Tech');
    await userEvent.type(screen.getByLabelText('Choose a password'), 'a strong new passphrase 3');
    await userEvent.click(screen.getByRole('button', { name: 'Create account and join' }));

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Acme Plumbing' }),
    ).toBeInTheDocument();
    const accept = api.calls.find((call) => call.path.endsWith('/accept'));
    expect(accept?.body).toEqual({
      token,
      name: 'Tariq Tech',
      password: 'a strong new passphrase 3',
    });
  });

  it('asks an existing account holder to sign in rather than set a password', async () => {
    mockApi({
      '/api/v1/auth/me': signedOut,
      'POST /api/v1/auth/invitations/preview': preview(true),
    });
    renderApp(`/invite?token=${token}`);
    expect(await screen.findByRole('link', { name: 'Sign in to accept' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Choose a password')).not.toBeInTheDocument();
  });

  it('explains an invitation that is no longer valid', async () => {
    mockApi({
      '/api/v1/auth/me': signedOut,
      'POST /api/v1/auth/invitations/preview': {
        status: 400,
        body: { error: { code: 'bad_request', message: 'Not valid', requestId: 'r4' } },
      },
    });
    renderApp(`/invite?token=${token}`);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'This invitation is not valid' }),
    ).toBeInTheDocument();
  });
});

describe('navigation by role', () => {
  const linkNames = () =>
    within(screen.getByRole('navigation', { name: 'Main' }))
      .getAllByRole('link')
      .map((link) => link.textContent);

  it('shows an owner every business page', async () => {
    mockApi({ '/api/v1/auth/me': { body: meAs('owner') } });
    renderApp('/');
    await screen.findByRole('heading', { level: 1, name: 'Acme Plumbing' });
    expect(linkNames()).toEqual([
      'Overview',
      'Leads',
      'Inbox',
      'Calendar',
      'Quotes',
      'Reports',
      'Campaigns',
      'Calls',
      'Possible duplicates',
      'Team',
      'Business details',
      'Plan and usage',
      'Activity log',
      'Getting started',
      'Services',
      'Opening hours',
      'Service area',
      'Booking rules',
      'Pricebook',
      'Pricing rules',
      'Assistant',
      'Emergencies and alerts',
      'Phone and text replies',
      'Reviews',
      'Team skills',
      'Integrations',
    ]);
  });

  it('shows a technician the overview and their calendar, and no platform pages', async () => {
    mockApi({ '/api/v1/auth/me': { body: meAs('technician') } });
    renderApp('/');
    await screen.findByRole('heading', { level: 1, name: 'Acme Plumbing' });
    expect(linkNames()).toEqual(['Overview', 'Calendar']);
  });

  it('refuses a page the role may not see even when its address is typed in', async () => {
    const api = mockApi({ '/api/v1/auth/me': { body: meAs('technician') } });
    renderApp(`/t/${TENANT}/team`);
    expect(await screen.findByText('You do not have access to this page')).toBeInTheDocument();
    expect(api.calls.map((call) => call.path)).toEqual(['/api/v1/auth/me']);
  });

  it('reports a business the person does not belong to as not found', async () => {
    const api = mockApi({ '/api/v1/auth/me': { body: meAs('owner') } });
    renderApp(`/t/${OTHER_TENANT}/team`);
    expect(await screen.findByText('Business not found')).toBeInTheDocument();
    expect(api.calls.some((call) => call.path.includes(OTHER_TENANT))).toBe(false);
  });

  it('hides the platform console from people without the platform role', async () => {
    mockApi({ '/api/v1/auth/me': { body: meAs('owner') } });
    renderApp('/platform/tenants');
    expect(await screen.findByText('Page not found')).toBeInTheDocument();
  });

  it('explains a suspended business instead of showing its pages', async () => {
    const me = meAs('owner');
    me.memberships[0]!.tenantStatus = 'suspended';
    mockApi({ '/api/v1/auth/me': { body: me } });
    renderApp(`/t/${TENANT}`);
    expect(await screen.findByText('Acme Plumbing is suspended')).toBeInTheDocument();
  });

  it('signs out and returns to sign-in', async () => {
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      'POST /api/v1/auth/logout': { body: { ok: true } },
    });
    renderApp('/');
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Sign in' })).toBeInTheDocument();
    expect(api.calls.some((call) => call.path === '/api/v1/auth/logout')).toBe(true);
  });
});

describe('team page', () => {
  const routes = (role: TenantRole) => ({
    '/api/v1/auth/me': { body: meAs(role) },
    [`GET /api/v1/t/${TENANT}/members`]: {
      body: {
        items: [
          member('01930000-0000-7000-8000-0000000000c1', USER, 'Olivia Owner', role),
          member(MEMBER, '01930000-0000-7000-8000-000000000009', 'Dana Dispatcher', 'dispatcher'),
        ],
      },
    },
    [`GET /api/v1/t/${TENANT}/invitations`]: { body: { items: [] } },
  });

  it('lets an owner change a role and asks before removing someone', async () => {
    const api = mockApi({
      ...routes('owner'),
      [`PATCH /api/v1/t/${TENANT}/members/${MEMBER}`]: {
        body: member(MEMBER, '01930000-0000-7000-8000-000000000009', 'Dana Dispatcher', 'admin'),
      },
      [`DELETE /api/v1/t/${TENANT}/members/${MEMBER}`]: { body: { ok: true } },
    });
    renderApp(`/t/${TENANT}/team`);

    await userEvent.selectOptions(
      await screen.findByLabelText('Role for Dana Dispatcher'),
      'Office manager',
    );
    await waitFor(() =>
      expect(api.calls.find((call) => call.method === 'PATCH')?.body).toEqual({ role: 'admin' }),
    );

    // The person cannot edit their own row.
    expect(screen.queryByLabelText('Role for Olivia Owner')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Remove Dana Dispatcher' }));
    expect(api.calls.some((call) => call.method === 'DELETE')).toBe(false);
    const confirm = screen.getByRole('group', { name: 'Remove Dana Dispatcher from the team?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(api.calls.some((call) => call.method === 'DELETE')).toBe(true));
  });

  it('sends an invitation and shows a conflict from the server', async () => {
    let attempt = 0;
    const api = mockApi({
      ...routes('owner'),
      [`POST /api/v1/t/${TENANT}/invitations`]: () => {
        attempt += 1;
        return attempt === 1
          ? {
              status: 201,
              body: {
                id: '01930000-0000-7000-8000-0000000000f1',
                email: 'new@example.test',
                role: 'dispatcher',
                expiresAt: ISO,
                createdAt: ISO,
              },
            }
          : {
              status: 409,
              body: {
                error: {
                  code: 'conflict',
                  message: 'This person already has a pending invitation',
                  requestId: 'r5',
                },
              },
            };
      },
    });
    renderApp(`/t/${TENANT}/team`);
    const email = await screen.findByLabelText('Email address');
    await userEvent.type(email, 'new@example.test');
    await userEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
    expect(
      await screen.findByText(/The invitation to new@example.test is on its way/),
    ).toBeInTheDocument();
    expect(api.calls.find((call) => call.method === 'POST')?.body).toEqual({
      email: 'new@example.test',
      role: 'dispatcher',
    });

    await userEvent.type(screen.getByLabelText('Email address'), 'new@example.test');
    await userEvent.click(screen.getByRole('button', { name: 'Send invitation' }));
    expect(
      await screen.findByText('This person already has a pending invitation'),
    ).toBeInTheDocument();
  });

  it('does not offer the owner role to an office manager', async () => {
    mockApi(routes('admin'));
    renderApp(`/t/${TENANT}/team`);
    const role = await screen.findByLabelText('Role');
    const options = within(role)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(options).not.toContain('Owner');
    expect(options).toContain('Dispatcher');
  });

  it('has no automatically detectable accessibility problems', async () => {
    mockApi(routes('owner'));
    const { container } = renderApp(`/t/${TENANT}/team`);
    await screen.findByLabelText('Role for Dana Dispatcher');
    expect(await accessibilityViolations(container)).toEqual([]);
  });
});

describe('phone numbers waiting for approval', () => {
  it('lets a platform administrator approve one after confirming', async () => {
    const me = meAs('owner');
    me.user.isPlatformAdmin = true;
    const id = '01930000-0000-7000-8000-0000000000aa';
    const api = mockApi({
      '/api/v1/auth/me': { body: me },
      '/api/v1/platform/phone-numbers': {
        body: {
          items: [
            {
              id,
              tenantId: TENANT,
              tenantName: 'Acme Plumbing',
              number: '+14155550100',
              forwardTo: null,
              createdAt: '2026-12-01T10:00:00.000Z',
            },
          ],
        },
      },
      [`POST /api/v1/platform/phone-numbers/${id}/approve`]: { body: { ok: true } },
    });
    renderApp('/platform/numbers');
    await userEvent.click(await screen.findByRole('button', { name: 'Approve +14155550100' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(api.calls.some((call) => call.path.endsWith(`${id}/approve`))).toBe(true),
    );
  });
});
