import type { Feature, MeResponse, TenantRole } from '@quotering/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { accessibilityViolations, mockApi, renderApp } from './render';

const TENANT = '01930000-0000-7000-8000-00000000000a';
const USER = '01930000-0000-7000-8000-000000000001';
const BASE = `/api/v1/t/${TENANT}`;

function meAs(role: TenantRole, features?: Feature[], mfaEnabled = false): MeResponse {
  return {
    user: {
      id: USER,
      email: 'olivia@example.test',
      name: 'Olivia Owner',
      emailVerified: true,
      isPlatformAdmin: false,
      mfaEnabled,
    },
    memberships: [
      {
        tenantId: TENANT,
        tenantName: 'Acme Plumbing',
        tenantSlug: 'acme-plumbing',
        tenantStatus: 'active',
        role,
        ...(features ? { features } : {}),
      },
    ],
  };
}

const navLinks = () =>
  within(screen.getByRole('navigation', { name: 'Main' }))
    .getAllByRole('link')
    .map((link) => link.textContent);

describe('plans in the interface', () => {
  it('hide what the plan leaves out', async () => {
    mockApi({
      '/api/v1/auth/me': { body: meAs('owner', ['assistant', 'reports_export']) },
      [`${BASE}/plan`]: {
        body: {
          plan: 'starter',
          label: 'Starter',
          features: ['assistant', 'reports_export'],
          limits: { members: 5, messagesPerMonth: 1000 },
          usage: { members: 3, messagesThisMonth: 1000, monthStart: '2026-12-01T00:00:00.000Z' },
        },
      },
    });
    const { container } = renderApp(`/t/${TENANT}/plan`);
    const main = within(await screen.findByRole('main'));
    expect(await main.findByText('Starter plan')).toBeInTheDocument();
    expect(main.getByText(/3 of 5, counting open invitations/)).toBeInTheDocument();
    expect(main.getByText(/1000 of 1000 since/)).toBeInTheDocument();
    expect(main.getByText(/allowance is used up/)).toBeInTheDocument();
    expect(main.getByRole('row', { name: /Campaigns Not included/ })).toBeInTheDocument();
    expect(main.getByRole('row', { name: /Report downloads Included/ })).toBeInTheDocument();
    const links = navLinks();
    expect(links).toContain('Plan and usage');
    expect(links).not.toContain('Campaigns');
    expect(links).not.toContain('Integrations');
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('show everything when the plan includes it', async () => {
    mockApi({ '/api/v1/auth/me': { body: meAs('owner', ['campaigns', 'integrations']) } });
    renderApp(`/t/${TENANT}`);
    await screen.findByRole('main');
    expect(navLinks()).toEqual(expect.arrayContaining(['Campaigns', 'Integrations']));
  });
});

describe('two-step sign-in', () => {
  it('asks for a code after the password, then signs in', async () => {
    let signedIn = false;
    const api = mockApi({
      '/api/v1/auth/me': () =>
        signedIn
          ? { body: meAs('owner') }
          : {
              status: 401,
              body: { error: { code: 'unauthenticated', message: 'Sign in', requestId: 'r' } },
            },
      'POST /api/v1/auth/login': { body: { mfaRequired: true, challenge: 'c'.repeat(43) } },
      'POST /api/v1/auth/login/mfa': () => {
        signedIn = true;
        return { body: meAs('owner', undefined, true) };
      },
    });
    const user = userEvent.setup();
    const { container } = renderApp('/login');
    await user.type(await screen.findByLabelText('Email'), 'olivia@example.test');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery staple');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Enter your code' })).toBeInTheDocument();
    expect(await accessibilityViolations(container)).toEqual([]);
    await user.type(screen.getByLabelText('Code'), '123456');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() =>
      expect(api.calls.find((c) => c.path === '/api/v1/auth/login/mfa')?.body).toEqual({
        challenge: 'c'.repeat(43),
        code: '123456',
      }),
    );
  });

  it('is set up from the account page, with recovery codes shown once', async () => {
    const api = mockApi({
      '/api/v1/auth/me': { body: meAs('owner') },
      '/api/v1/auth/sessions': { body: { items: [] } },
      'POST /api/v1/auth/mfa/setup': {
        body: {
          secret: 'JBSWY3DPEHPK3PXP',
          otpauthUrl: 'otpauth://totp/QuoteRing:o?secret=JBSWY3DPEHPK3PXP',
        },
      },
      'POST /api/v1/auth/mfa/enable': {
        body: { recoveryCodes: ['abcd-efgh', 'ijkl-mnop'] },
      },
    });
    const user = userEvent.setup();
    renderApp('/account');
    await user.click(await screen.findByRole('button', { name: 'Set up two-step sign-in' }));
    expect(await screen.findByText('JBSWY3DPEHPK3PXP')).toBeInTheDocument();
    await user.type(screen.getByLabelText('The 6-digit code the app shows'), '654321');
    await user.click(screen.getByRole('button', { name: 'Turn on' }));
    const codes = within(await screen.findByRole('list', { name: 'Recovery codes' }));
    expect(codes.getByText('abcd-efgh')).toBeInTheDocument();
    expect(screen.getByText(/will not be shown again/)).toBeInTheDocument();
    expect(api.calls.find((c) => c.path === '/api/v1/auth/mfa/enable')?.body).toEqual({
      code: '654321',
    });
  });
});
