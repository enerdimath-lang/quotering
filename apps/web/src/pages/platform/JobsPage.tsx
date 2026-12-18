import { Button, ErrorState, LoadingState, PageHeader, Table } from '@quotering/ui';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { apiRequest } from '../../lib/api';

const queuesSchema = z.object({
  items: z.array(
    z.object({
      name: z.string(),
      waiting: z.number(),
      active: z.number(),
      retrying: z.number(),
      failed: z.number(),
      completed: z.number(),
      dead: z.number(),
    }),
  ),
});

/** Every background queue and how its work is getting on. Refreshes every 30 seconds. */
export function JobsPage() {
  const queues = useQuery({
    queryKey: ['platform', 'jobs'],
    refetchInterval: 30_000,
    queryFn: ({ signal }) => apiRequest('/api/v1/platform/jobs', { schema: queuesSchema, signal }),
  });

  return (
    <div className="qr-stack">
      <PageHeader
        title="Background jobs"
        description="Work waiting, running and given up on. Dead jobs ran out of attempts and need a look."
      />
      {queues.isPending ? (
        <LoadingState label="Loading queues" />
      ) : queues.isError ? (
        <ErrorState
          title="Queues could not be loaded"
          action={<Button onClick={() => void queues.refetch()}>Try again</Button>}
        />
      ) : (
        <Table
          caption="Queues"
          columns={['Queue', 'Waiting', 'Running', 'Retrying', 'Failed', 'Dead', 'Done']}
        >
          {queues.data.items.map((queue) => (
            <tr key={queue.name}>
              <td>
                <code>{queue.name}</code>
              </td>
              <td>{queue.waiting}</td>
              <td>{queue.active}</td>
              <td>{queue.retrying}</td>
              <td>{queue.failed}</td>
              <td>{queue.dead > 0 ? <strong>{queue.dead}</strong> : 0}</td>
              <td>{queue.completed}</td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}
