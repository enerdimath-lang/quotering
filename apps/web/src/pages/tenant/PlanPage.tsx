import { FEATURE_LABELS, FEATURES, planResponseSchema } from '@quotering/shared';
import { Badge, Button, Card, ErrorState, LoadingState, PageHeader, Table } from '@quotering/ui';
import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '../../lib/api';
import { formatDate } from '../../lib/format';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

/** What the business's plan includes and how much of it is used this month. */
export function PlanPage() {
  const { membership, base, key } = useTenantApi();
  const allowed = can(membership, 'settings:read');
  const plan = useQuery({
    queryKey: key('plan'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(`${base}/plan`, { schema: planResponseSchema, signal }),
  });
  if (!allowed) return <NoAccess />;
  if (plan.isPending) return <LoadingState label="Loading the plan" />;
  if (plan.isError) {
    return (
      <ErrorState
        title="The plan could not be loaded"
        action={<Button onClick={() => void plan.refetch()}>Try again</Button>}
      />
    );
  }
  const { data } = plan;
  const messagesLimit = data.limits.messagesPerMonth;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Plan and usage"
        description="Plans are changed by QuoteRing. Contact support to change yours."
      />
      <Card title={`${data.label} plan`}>
        <dl className="qr-facts">
          <dt>People</dt>
          <dd>
            {data.usage.members} of {data.limits.members}, counting open invitations
          </dd>
          <dt>Messages to customers</dt>
          <dd>
            {messagesLimit === null
              ? `${data.usage.messagesThisMonth} since ${formatDate(data.usage.monthStart)}, no limit`
              : `${data.usage.messagesThisMonth} of ${messagesLimit} since ${formatDate(data.usage.monthStart)}`}
          </dd>
        </dl>
        {messagesLimit !== null && data.usage.messagesThisMonth >= messagesLimit ? (
          <p role="status">
            The monthly allowance is used up. Messages are held back until next month; opt-out
            confirmations still go out.
          </p>
        ) : null}
      </Card>
      <Table caption="Features" columns={['Feature', 'Included']}>
        {FEATURES.map((feature) => (
          <tr key={feature}>
            <td>{FEATURE_LABELS[feature]}</td>
            <td>
              {data.features.includes(feature) ? (
                <Badge tone="success">Included</Badge>
              ) : (
                <Badge>Not included</Badge>
              )}
            </td>
          </tr>
        ))}
      </Table>
    </div>
  );
}
