import {
  auditEventPageSchema,
  ROLE_LABELS,
  type AuditEvent,
  type TenantRole,
} from '@quotering/shared';
import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  Table,
} from '@quotering/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { periodEnding } from '../reports/ReportsPage';
import { apiRequest } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { can, NoAccess, useTenant } from '../../lib/session';

const ACTION_LABELS: Record<string, string> = {
  'tenant.created': 'Business account created',
  'tenant.updated': 'Business details changed',
  'invitation.created': 'Invitation sent',
  'invitation.revoked': 'Invitation withdrawn',
  'invitation.accepted': 'Invitation accepted',
  'member.role_changed': 'Role changed',
  'member.disabled': 'Access paused',
  'member.enabled': 'Access restored',
  'member.removed': 'Member removed',
  'platform.tenant_suspended': 'Business suspended by QuoteRing',
  'platform.tenant_reactivated': 'Business reactivated by QuoteRing',
};

const roleLabel = (value: unknown) =>
  typeof value === 'string' && value in ROLE_LABELS ? ROLE_LABELS[value as TenantRole] : null;

function describe(event: AuditEvent): string {
  const from = roleLabel(event.metadata.from);
  const to = roleLabel(event.metadata.to);
  if (from && to) return `${from} to ${to}`;
  const role = roleLabel(event.metadata.role);
  if (role) return role;
  return typeof event.metadata.reason === 'string' ? event.metadata.reason : '';
}

export function AuditLogPage() {
  const { membership } = useTenant();
  const allowed = can(membership, 'audit:read');
  const [last30] = useState(() => periodEnding(new Date(), 30));
  const events = useInfiniteQuery({
    queryKey: ['tenant', membership.tenantId, 'audit'],
    enabled: allowed,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      apiRequest(
        `/api/v1/t/${membership.tenantId}/audit-events?limit=50${
          pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''
        }`,
        { schema: auditEventPageSchema, signal },
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
  if (!allowed) return <NoAccess />;
  const items = events.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="qr-stack">
      <PageHeader
        title="Activity log"
        description="A permanent record of changes to this business account and who made them."
        actions={
          <a
            className="qr-link"
            href={`/api/v1/t/${membership.tenantId}/audit-events/export?from=${last30.from}&to=${last30.to}`}
            download
          >
            Download the last 30 days (CSV)
          </a>
        }
      />
      <Card>
        {events.isPending ? (
          <LoadingState label="Loading activity" />
        ) : events.isError ? (
          <ErrorState
            title="The activity log could not be loaded"
            action={<Button onClick={() => void events.refetch()}>Try again</Button>}
          />
        ) : items.length === 0 ? (
          <EmptyState title="No activity yet" />
        ) : (
          <div className="qr-stack">
            <Table caption="Activity" columns={['When', 'Who', 'What', 'Details']}>
              {items.map((event) => (
                <tr key={event.id}>
                  <td>{formatDateTime(event.createdAt)}</td>
                  <td>{event.actorName ?? 'QuoteRing'}</td>
                  <td>{ACTION_LABELS[event.action] ?? event.action}</td>
                  <td>{describe(event)}</td>
                </tr>
              ))}
            </Table>
            {events.hasNextPage ? (
              <div>
                <Button
                  loading={events.isFetchingNextPage}
                  onClick={() => void events.fetchNextPage()}
                >
                  Show older activity
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </Card>
    </div>
  );
}
