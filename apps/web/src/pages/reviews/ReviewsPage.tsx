import {
  REVIEW_REQUEST_GAP_DAYS,
  reviewRequestListSchema,
  reviewSettingsResponseSchema,
} from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  CheckboxField,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  Table,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { z } from 'zod';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

type Settings = z.infer<typeof reviewSettingsResponseSchema>;

/** The review settings, starting from what is saved. */
function SettingsForm({ initial, editable }: { initial: Settings; editable: boolean }) {
  const { base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [reviewUrl, setReviewUrl] = useState(initial.reviewUrl ?? '');
  const [delayHours, setDelayHours] = useState(String(initial.delayHours));
  const save = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/review-settings`, {
        method: 'PUT',
        body: { enabled, reviewUrl, delayHours: Number(delayHours) },
        schema: reviewSettingsResponseSchema,
      }),
    onSuccess: (data) => queryClient.setQueryData(key('review-settings'), data),
  });

  return (
    <Card title="Review requests">
      <form
        className="qr-stack"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
        {save.isSuccess ? <p role="status">Saved.</p> : null}
        <CheckboxField
          label="Ask customers for a review after a completed visit"
          checked={enabled}
          disabled={!editable}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        <TextField
          label="Review address"
          type="url"
          value={reviewUrl}
          disabled={!editable}
          placeholder="https://g.page/r/..."
          onChange={(event) => setReviewUrl(event.target.value)}
          hint="For example the link to your Google review form. It is sent to every customer asked."
        />
        <TextField
          label="Hours after the visit"
          type="number"
          min={1}
          max={72}
          value={delayHours}
          disabled={!editable}
          onChange={(event) => setDelayHours(event.target.value)}
        />
        <p className="qr-muted">
          A customer is asked at most once in {REVIEW_REQUEST_GAP_DAYS} days, only if they agreed to
          be contacted and have not opted out. The text also links to a short feedback form;
          answering it never changes who is asked for a review.
        </p>
        {editable ? (
          <div>
            <Button type="submit" loading={save.isPending}>
              Save
            </Button>
          </div>
        ) : null}
      </form>
    </Card>
  );
}

/** Review requests after completed visits, and what customers said when they answered. */
export function ReviewsPage() {
  const { membership, base, key } = useTenantApi();
  const allowed = can(membership, 'settings:read');
  const settings = useQuery({
    queryKey: key('review-settings'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/review-settings`, { schema: reviewSettingsResponseSchema, signal }),
  });
  const requests = useQuery({
    queryKey: key('review-requests'),
    enabled: allowed && can(membership, 'leads:read'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/review-requests`, { schema: reviewRequestListSchema, signal }),
  });
  if (!allowed) return <NoAccess />;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Reviews"
        description="Customers are asked for a review after a completed visit. Everyone is asked, whatever they think of the work."
      />
      {settings.isPending ? (
        <LoadingState label="Loading settings" />
      ) : settings.isError ? (
        <ErrorState title="Settings could not be loaded" />
      ) : (
        <SettingsForm initial={settings.data} editable={can(membership, 'settings:write')} />
      )}
      {requests.data ? (
        requests.data.items.length === 0 ? (
          <EmptyState title="No review requests yet" />
        ) : (
          <Table
            caption="Requests and feedback"
            columns={['Customer', 'Asked', 'Status', 'Rating', 'Comment']}
          >
            {requests.data.items.map((request) => (
              <tr key={request.id}>
                <td>{request.contactName}</td>
                <td>{formatDateTime(request.createdAt)}</td>
                <td>
                  {request.status === 'sent'
                    ? 'Sent'
                    : request.status === 'no_channel'
                      ? 'No way to text'
                      : `Not sent (${(request.blockedReason ?? '').replace(/_/g, ' ')})`}
                </td>
                <td>{request.rating === null ? '' : `${request.rating} of 5`}</td>
                <td>{request.comment ?? ''}</td>
              </tr>
            ))}
          </Table>
        )
      ) : null}
    </div>
  );
}
