import {
  Alert,
  Button,
  ConfirmButton,
  ErrorState,
  LoadingState,
  PageHeader,
  Table,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';

const retriedSchema = z.object({ retried: z.number() });
const queuesSchema = z.object({
  worker: z.object({ running: z.boolean(), lastSeenAt: z.string().nullable() }),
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

  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: (queue: string) =>
      apiRequest(`/api/v1/platform/jobs/${queue}/retry`, {
        method: 'POST',
        schema: retriedSchema,
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['platform', 'jobs'] }),
  });

  return (
    <div className="qr-stack">
      <PageHeader
        title="Background jobs"
        description="Work waiting, running and given up on. Dead jobs ran out of attempts and need a look."
      />
      {queues.data && !queues.data.worker.running ? (
        <Alert tone="danger" title="The worker is not running">
          No texts, emails, reminders or calendar updates go out until it is started again.{' '}
          {queues.data.worker.lastSeenAt
            ? `It last answered ${formatDateTime(queues.data.worker.lastSeenAt)}.`
            : 'It has not answered yet.'}
        </Alert>
      ) : null}
      {retry.isError ? <Alert tone="danger">{errorMessage(retry.error)}</Alert> : null}
      {retry.isSuccess ? (
        <Alert tone="success">Put back in the queue: {retry.data.retried}.</Alert>
      ) : null}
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
          columns={['Queue', 'Waiting', 'Running', 'Retrying', 'Failed', 'Dead', 'Done', 'Actions']}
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
              <td>
                {queue.dead > 0 ? (
                  <ConfirmButton
                    label={`Try dead jobs again: ${queue.name}`}
                    question="Try these jobs again? Fix the cause first. Texts and emails that are still wanted will go out."
                    confirmLabel="Try again"
                    loading={retry.isPending && retry.variables === queue.name}
                    onConfirm={() => retry.mutate(queue.name)}
                  >
                    Try again
                  </ConfirmButton>
                ) : (
                  <span className="qr-muted">None</span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}
