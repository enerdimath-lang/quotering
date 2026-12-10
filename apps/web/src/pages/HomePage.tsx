import { EmptyState } from '@quotering/ui';
import { Navigate } from 'react-router';
import { useSession } from '../lib/session';

/** Sends a signed-in person to their business, or explains why there is nothing to show. */
export function HomePage() {
  const { me } = useSession();
  const first = me.memberships.find((m) => m.tenantStatus === 'active') ?? me.memberships[0];
  if (first) return <Navigate to={`/t/${first.tenantId}`} replace />;
  if (me.user.isPlatformAdmin) return <Navigate to="/platform/tenants" replace />;
  return (
    <EmptyState
      title="You are not part of a business yet"
      description="Ask an owner or office manager to invite you. The invitation arrives by email."
    />
  );
}
