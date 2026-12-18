import {
  meResponseSchema,
  roleHasPermission,
  type Feature,
  type MembershipSummary,
  type MeResponse,
  type Permission,
} from '@quotering/shared';
import { Alert, Button, ErrorState, LoadingState } from '@quotering/ui';
import { useQuery } from '@tanstack/react-query';
import { Navigate, Outlet, useLocation, useOutletContext, useParams } from 'react-router';
import { ApiError, apiRequest } from './api';

export const ME_KEY = ['me'] as const;

/** The signed-in user, or null when nobody is signed in. The server is the only source of truth. */
export function useMe() {
  return useQuery({
    queryKey: ME_KEY,
    queryFn: async ({ signal }): Promise<MeResponse | null> => {
      try {
        return await apiRequest('/api/v1/auth/me', { schema: meResponseSchema, signal });
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) return null;
        throw error;
      }
    },
    staleTime: 60_000,
  });
}

interface SessionContext {
  me: MeResponse;
}
interface TenantContext extends SessionContext {
  membership: MembershipSummary;
}

/** Gate for every signed-in page. Sends visitors to sign-in and brings them back afterwards. */
export function RequireAuth() {
  const me = useMe();
  const location = useLocation();
  if (me.isPending) return <LoadingState label="Loading your account" />;
  if (me.isError) {
    return (
      <ErrorState
        title="QuoteRing could not load your account"
        description="Check your connection and try again."
        action={<Button onClick={() => void me.refetch()}>Try again</Button>}
      />
    );
  }
  if (!me.data) {
    const from = `${location.pathname}${location.search}`;
    return <Navigate to="/login" replace state={from === '/' ? undefined : { from }} />;
  }
  return <Outlet context={{ me: me.data } satisfies SessionContext} />;
}

export function useSession(): SessionContext {
  return useOutletContext<SessionContext>();
}

/**
 * Gate for pages inside one business. The address names the business; the membership list from
 * the server decides whether this person may see it. Hiding a page here is a convenience only:
 * the API enforces the same rule on every request.
 */
export function TenantGate() {
  const { me } = useSession();
  const { tenantId } = useParams();
  const membership = me.memberships.find((m) => m.tenantId === tenantId);
  if (!membership) {
    return (
      <ErrorState
        title="Business not found"
        description="This business does not exist or you are not a member of it."
      />
    );
  }
  if (membership.tenantStatus === 'suspended') {
    return (
      <Alert tone="warning" title={`${membership.tenantName} is suspended`}>
        Nobody can use this business account at the moment. Contact QuoteRing support.
      </Alert>
    );
  }
  return <Outlet context={{ me, membership } satisfies TenantContext} />;
}

export function useTenant(): TenantContext {
  return useOutletContext<TenantContext>();
}

export function can(membership: MembershipSummary, permission: Permission): boolean {
  return roleHasPermission(membership.role, permission);
}

/** Whether the business's plan includes a feature. An older session without the list allows all. */
export function hasFeature(membership: MembershipSummary, feature: Feature): boolean {
  return membership.features === undefined || membership.features.includes(feature);
}

export function PlatformGate() {
  const { me } = useSession();
  if (!me.user.isPlatformAdmin) {
    return <ErrorState title="Page not found" description="There is nothing at this address." />;
  }
  return <Outlet context={{ me } satisfies SessionContext} />;
}

export function NoAccess() {
  return (
    <ErrorState
      title="You do not have access to this page"
      description="Ask an owner or office manager of this business if you need it."
    />
  );
}
