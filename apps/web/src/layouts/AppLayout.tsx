import {
  inboxCountsSchema,
  okResponseSchema,
  ROLE_LABELS,
  roleHasPermission,
  type Feature,
  type MembershipSummary,
  type MeResponse,
} from '@quotering/shared';
import { Badge, Button, LoadingState, SkipLink } from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Suspense, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate, useParams } from 'react-router';
import { apiRequest } from '../lib/api';
import { ErrorBoundary } from '../lib/ErrorBoundary';
import { LIST_REFRESH_MS } from '../lib/queryClient';
import { ME_KEY, useSession } from '../lib/session';

export interface NavItem {
  to: string;
  label: string;
  /** Match the address exactly, for a section's landing page. */
  end?: boolean;
}

export interface NavSection {
  title: string;
  items: NavItem[];
}

/**
 * One function decides the whole navigation from the person's role in the current business.
 * Later phases extend it with plan, feature flag and industry template. It only hides links:
 * the API enforces every permission again.
 */
export function buildNavigation(
  me: MeResponse,
  membership: MembershipSummary | undefined,
): NavSection[] {
  const sections: NavSection[] = [];
  if (membership && membership.tenantStatus === 'active') {
    const base = `/t/${membership.tenantId}`;
    const items: NavItem[] = [{ to: base, label: 'Overview', end: true }];
    // What the plan includes. A session without the list predates plans and allows everything.
    const included = (feature: Feature) =>
      membership.features === undefined || membership.features.includes(feature);
    if (roleHasPermission(membership.role, 'leads:read')) {
      items.push({ to: `${base}/leads`, label: 'Leads' });
    }
    if (roleHasPermission(membership.role, 'conversations:read')) {
      items.push({ to: `${base}/inbox`, label: 'Inbox' });
    }
    if (roleHasPermission(membership.role, 'appointments:read_assigned')) {
      items.push({ to: `${base}/calendar`, label: 'Calendar' });
    }
    if (roleHasPermission(membership.role, 'quotes:read')) {
      items.push({ to: `${base}/quotes`, label: 'Quotes' });
    }
    if (roleHasPermission(membership.role, 'reports:read')) {
      items.push({ to: `${base}/reports`, label: 'Reports' });
    }
    if (roleHasPermission(membership.role, 'reports:read') && included('campaigns')) {
      items.push({ to: `${base}/campaigns`, label: 'Campaigns' });
    }
    if (roleHasPermission(membership.role, 'calls:read')) {
      items.push({ to: `${base}/calls`, label: 'Calls' });
    }
    if (roleHasPermission(membership.role, 'contacts:read')) {
      items.push({ to: `${base}/duplicates`, label: 'Possible duplicates' });
    }
    if (roleHasPermission(membership.role, 'members:read')) {
      items.push({ to: `${base}/team`, label: 'Team' });
    }
    if (roleHasPermission(membership.role, 'tenant:update')) {
      items.push({ to: `${base}/settings`, label: 'Business details' });
    }
    if (roleHasPermission(membership.role, 'settings:read')) {
      items.push({ to: `${base}/plan`, label: 'Plan and usage' });
    }
    if (roleHasPermission(membership.role, 'audit:read')) {
      items.push({ to: `${base}/audit`, label: 'Activity log' });
    }
    sections.push({ title: 'Business', items });

    const has = (permission: Parameters<typeof roleHasPermission>[1]) =>
      roleHasPermission(membership.role, permission);
    const setup: NavItem[] = [];
    if (has('settings:read')) {
      setup.push(
        { to: `${base}/setup`, label: 'Getting started' },
        { to: `${base}/services`, label: 'Services' },
        { to: `${base}/hours`, label: 'Opening hours' },
        { to: `${base}/service-area`, label: 'Service area' },
        { to: `${base}/booking-rules`, label: 'Booking rules' },
      );
    }
    if (has('pricing:read')) {
      setup.push(
        { to: `${base}/pricing`, label: 'Pricebook' },
        { to: `${base}/pricing-rules`, label: 'Pricing rules' },
      );
    }
    if (has('settings:read')) {
      setup.push(
        { to: `${base}/assistant`, label: 'Assistant' },
        { to: `${base}/alerts`, label: 'Emergencies and alerts' },
        { to: `${base}/phone`, label: 'Phone and text replies' },
        { to: `${base}/reviews`, label: 'Reviews' },
      );
      if (has('members:read')) setup.push({ to: `${base}/skills`, label: 'Team skills' });
    }
    if (has('integrations:read') && included('integrations')) {
      setup.push({ to: `${base}/integrations`, label: 'Integrations' });
    }
    if (setup.length > 0) sections.push({ title: 'Setup', items: setup });
  }
  if (me.user.isPlatformAdmin) {
    sections.push({
      title: 'Platform',
      items: [
        { to: '/platform/tenants', label: 'Businesses' },
        { to: '/platform/users', label: 'Users' },
        { to: '/platform/numbers', label: 'Phone numbers' },
        { to: '/system', label: 'System status' },
        { to: '/platform/jobs', label: 'Background jobs' },
      ],
    });
  }
  return sections;
}

/** How many conversations have messages nobody has read. Says nothing when there are none. */
function UnreadBadge({ tenantId }: { tenantId: string }) {
  const counts = useQuery({
    queryKey: ['tenant', tenantId, 'conversations', 'counts'],
    refetchInterval: LIST_REFRESH_MS,
    queryFn: ({ signal }) =>
      apiRequest(`/api/v1/t/${tenantId}/conversations/counts`, {
        schema: inboxCountsSchema,
        signal,
      }),
  });
  const unread = counts.data?.unread ?? 0;
  return unread > 0 ? <Badge tone="info">{unread} new</Badge> : null;
}

export function AppLayout() {
  const session = useSession();
  const { me } = session;
  const { tenantId } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const membership = me.memberships.find((m) => m.tenantId === tenantId) ?? me.memberships[0];
  const navigation = buildNavigation(me, membership);
  const { pathname } = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);

  const signOut = useMutation({
    mutationFn: () =>
      apiRequest('/api/v1/auth/logout', { method: 'POST', schema: okResponseSchema }),
    onSettled: () => {
      // Drop everything fetched for this person before anyone else uses the browser.
      queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== ME_KEY[0] });
      queryClient.setQueryData(ME_KEY, null);
    },
  });

  return (
    <div className="qr-shell">
      <SkipLink />
      <aside className="qr-shell__sidebar" data-open={menuOpen}>
        <div className="qr-shell__top">
          <NavLink to="/" className="qr-shell__brand">
            QuoteRing
          </NavLink>
          <span className="qr-shell__menu">
            <Button
              size="sm"
              aria-expanded={menuOpen}
              aria-controls="main-menu"
              onClick={() => setMenuOpen((open) => !open)}
            >
              Menu
            </Button>
          </span>
        </div>

        {me.memberships.length > 1 && membership ? (
          <div className="qr-field">
            <label htmlFor="business-switcher" className="qr-nav__section">
              Business
            </label>
            <select
              id="business-switcher"
              className="qr-input"
              value={membership.tenantId}
              onChange={(event) => void navigate(`/t/${event.target.value}`)}
            >
              {me.memberships.map((m) => (
                <option key={m.tenantId} value={m.tenantId}>
                  {m.tenantName}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <nav aria-label="Main" id="main-menu">
          {navigation.map((section) => (
            <div key={section.title}>
              <p className="qr-nav__section" id={`nav-${section.title}`}>
                {section.title === 'Business' && membership ? membership.tenantName : section.title}
              </p>
              <ul className="qr-nav" aria-labelledby={`nav-${section.title}`}>
                {section.items.map((item) => (
                  <li key={item.to}>
                    <NavLink
                      to={item.to}
                      end={item.end ?? false}
                      className="qr-nav__link"
                      onClick={() => setMenuOpen(false)}
                    >
                      {item.label}
                      {membership && item.to === `/t/${membership.tenantId}/inbox` ? (
                        <UnreadBadge tenantId={membership.tenantId} />
                      ) : null}
                    </NavLink>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>

        <div className="qr-shell__account">
          <div>
            <div>{me.user.name}</div>
            {membership ? <div className="qr-muted">{ROLE_LABELS[membership.role]}</div> : null}
          </div>
          <NavLink to="/account" className="qr-nav__link" onClick={() => setMenuOpen(false)}>
            Account and security
          </NavLink>
          <Button size="sm" loading={signOut.isPending} onClick={() => signOut.mutate()}>
            Sign out
          </Button>
        </div>
      </aside>
      <main id="main-content" className="qr-shell__main" tabIndex={-1}>
        <div className="qr-shell__content">
          {/* Keyed by address, so opening another page leaves a broken one behind. */}
          <ErrorBoundary key={pathname}>
            <Suspense fallback={<LoadingState label="Loading page" />}>
              <Outlet context={session} />
            </Suspense>
          </ErrorBoundary>
        </div>
      </main>
    </div>
  );
}
