import {
  BLOCK_REASON_LABELS,
  CALL_STATUS_LABELS,
  CALL_STATUSES,
  callPageSchema,
  type Call,
  type CallStatus,
} from '@quotering/shared';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  Table,
} from '@quotering/ui';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { apiRequest } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { LIST_REFRESH_MS } from '../../lib/queryClient';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const TONES: Record<CallStatus, 'info' | 'warning' | 'success' | 'danger'> = {
  ringing: 'info',
  answered: 'success',
  missed: 'warning',
  failed: 'danger',
};

/** What happened with the automatic text reply to a call, in plain words. */
export function describeReply(call: Pick<Call, 'status' | 'fromNumber' | 'reply'>): string {
  if (call.status === 'answered' || call.status === 'ringing') return 'Not needed';
  if (!call.fromNumber) return 'Not possible: the caller hid their number';
  if (!call.reply) return 'No reply sent';
  switch (call.reply.status) {
    case 'queued':
    case 'sending':
      return 'Text reply on its way';
    case 'sent':
      return 'Text reply sent';
    case 'delivered':
      return 'Text reply delivered';
    case 'failed':
      return 'Text reply could not be delivered';
    case 'unconfirmed':
      return 'Text reply may not have been sent. Please call back.';
    case 'blocked':
      return call.reply.blockedReason
        ? `Not sent. ${BLOCK_REASON_LABELS[call.reply.blockedReason]}.`
        : 'Not sent';
    default:
      return 'No reply sent';
  }
}

export function CallsPage() {
  const { membership, base, key } = useTenantApi();
  const allowed = can(membership, 'calls:read');
  const canSeeLeads = can(membership, 'leads:read');
  const [params, setParams] = useSearchParams();
  const chosen = params.get('status');
  const status = (CALL_STATUSES as readonly string[]).includes(chosen ?? '') ? chosen : null;

  const calls = useInfiniteQuery({
    queryKey: key('calls', status ?? 'all'),
    enabled: allowed,
    refetchInterval: LIST_REFRESH_MS,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams();
      if (status) query.set('status', status);
      if (pageParam) query.set('cursor', pageParam);
      return apiRequest(`${base}/calls?${query.toString()}`, { schema: callPageSchema, signal });
    },
    getNextPageParam: (last) => last.nextCursor,
  });

  if (!allowed) return <NoAccess />;
  const items = calls.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="qr-stack">
      <PageHeader
        title="Calls"
        description="Calls to your business numbers, and what happened after the ones nobody answered."
      />
      <Card title="Call list">
        <div className="qr-stack">
          <SelectField
            label="Show"
            name="status"
            value={status ?? ''}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setParams(value ? { status: value } : {});
            }}
            options={[
              { value: '', label: 'All calls' },
              ...CALL_STATUSES.map((value) => ({ value, label: CALL_STATUS_LABELS[value] })),
            ]}
          />
          {calls.isPending ? (
            <LoadingState label="Loading calls" />
          ) : calls.isError ? (
            <ErrorState
              title="Calls could not be loaded"
              action={<Button onClick={() => void calls.refetch()}>Try again</Button>}
            />
          ) : items.length === 0 ? (
            <EmptyState
              title={status ? 'No calls match' : 'No calls yet'}
              description={
                status
                  ? 'Choose "All calls" to see everything.'
                  : 'Calls appear here once a business number is connected and someone rings it.'
              }
            />
          ) : (
            <>
              <Table caption="Calls" columns={['When', 'Caller', 'Line', 'Outcome', 'Text reply']}>
                {items.map((item) => {
                  const caller = item.contactName ?? item.fromNumber ?? 'Hidden number';
                  return (
                    <tr key={item.id}>
                      <td>{formatDateTime(item.startedAt)}</td>
                      <td>
                        {item.leadId && canSeeLeads ? (
                          <Link
                            className="qr-link"
                            to={`/t/${membership.tenantId}/leads/${item.leadId}`}
                          >
                            {caller}
                          </Link>
                        ) : (
                          caller
                        )}
                        {item.contactName && item.fromNumber ? (
                          <div className="qr-muted">{item.fromNumber}</div>
                        ) : null}
                      </td>
                      <td>{item.numberLabel ?? item.toNumber}</td>
                      <td>
                        <Badge tone={TONES[item.status]}>{CALL_STATUS_LABELS[item.status]}</Badge>{' '}
                        {item.afterHours === true ? <Badge>Closed</Badge> : null}{' '}
                        {item.isTest ? <Badge>Test</Badge> : null}
                      </td>
                      <td>{describeReply(item)}</td>
                    </tr>
                  );
                })}
              </Table>
              {calls.hasNextPage ? (
                <div>
                  <Button
                    onClick={() => void calls.fetchNextPage()}
                    loading={calls.isFetchingNextPage}
                  >
                    Show more
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </div>
      </Card>
    </div>
  );
}
