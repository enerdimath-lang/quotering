import { metaResponseSchema, readinessResponseSchema } from '@quotering/shared';
import { Badge, Button, Card, ErrorState, LoadingState, PageHeader } from '@quotering/ui';
import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '../lib/api';

const CHECK_LABELS: Record<string, string> = {
  database: 'Database',
  job_queue: 'Background jobs',
};

export function SystemStatusPage() {
  const meta = useQuery({
    queryKey: ['system', 'meta'],
    queryFn: ({ signal }) => apiRequest('/api/v1/meta', { schema: metaResponseSchema, signal }),
  });
  const readiness = useQuery({
    queryKey: ['system', 'readiness'],
    queryFn: ({ signal }) =>
      apiRequest('/readyz', { schema: readinessResponseSchema, signal, acceptStatuses: [503] }),
    refetchInterval: 30_000,
  });

  const refresh = () => {
    void meta.refetch();
    void readiness.refetch();
  };

  return (
    <>
      <PageHeader
        title="System status"
        description="Whether the QuoteRing services this app depends on are running."
        actions={
          <Button onClick={refresh} loading={meta.isFetching || readiness.isFetching}>
            Check again
          </Button>
        }
      />

      {meta.isPending || readiness.isPending ? (
        <LoadingState label="Checking services" />
      ) : meta.isError || readiness.isError ? (
        <ErrorState
          title="The API is not reachable"
          description="The web app could not contact the QuoteRing API. If you are developing locally, start it with npm run dev."
          action={<Button onClick={refresh}>Try again</Button>}
        />
      ) : (
        <Card
          title="Services"
          actions={
            readiness.data.status === 'ready' ? (
              <Badge tone="success">All services running</Badge>
            ) : (
              <Badge tone="danger">Service problem</Badge>
            )
          }
        >
          <dl className="qr-details">
            <dt>API</dt>
            <dd>
              <Badge tone="success">Running</Badge> version {meta.data.version} (
              {meta.data.environment})
            </dd>
            {readiness.data.checks.map((check) => (
              <div key={check.name} style={{ display: 'contents' }}>
                <dt>{CHECK_LABELS[check.name] ?? check.name}</dt>
                <dd>
                  {check.ok ? (
                    <Badge tone="success">Running</Badge>
                  ) : (
                    <Badge tone="danger">Not available</Badge>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </Card>
      )}
    </>
  );
}
