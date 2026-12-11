import {
  AI_MODE_LABELS,
  CONVERSATION_CHANNEL_LABELS,
  CONVERSATION_FILTERS,
  conversationPageSchema,
  inboxCountsSchema,
  REVIEW_REASON_LABELS,
  type ConversationFilter,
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
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { apiRequest } from '../../lib/api';
import { formatDateTime } from '../../lib/format';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const FILTER_LABELS: Record<ConversationFilter, string> = {
  open: 'Open',
  needs_review: 'Needs a person',
  mine: 'Assigned to me',
  unassigned: 'Not assigned',
  closed: 'Closed',
};

/** How often the list asks for news while it is on screen. */
export const INBOX_REFRESH_MS = 15_000;

export function InboxPage() {
  const { membership, base, key } = useTenantApi();
  const allowed = can(membership, 'conversations:read');
  const [params, setParams] = useSearchParams();
  const chosen = params.get('filter') ?? '';
  const filter: ConversationFilter = (CONVERSATION_FILTERS as readonly string[]).includes(chosen)
    ? (chosen as ConversationFilter)
    : 'open';

  const counts = useQuery({
    queryKey: key('conversations', 'counts'),
    enabled: allowed,
    refetchInterval: INBOX_REFRESH_MS,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/conversations/counts`, { schema: inboxCountsSchema, signal }),
  });
  const list = useInfiniteQuery({
    queryKey: key('conversations', 'list', filter),
    enabled: allowed,
    refetchInterval: INBOX_REFRESH_MS,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams({ filter });
      if (pageParam) query.set('cursor', pageParam);
      return apiRequest(`${base}/conversations?${query.toString()}`, {
        schema: conversationPageSchema,
        signal,
      });
    },
    getNextPageParam: (last) => last.nextCursor,
  });

  if (!allowed) return <NoAccess />;
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="qr-stack">
      <PageHeader
        title="Inbox"
        description="Every conversation with a customer, whether the assistant or a person is answering."
      />
      {counts.data ? (
        <p className="qr-muted" role="status">
          {counts.data.open} open · {counts.data.needsReview} need a person · {counts.data.unread}{' '}
          with new messages
        </p>
      ) : null}
      <Card title="Conversations">
        <div className="qr-stack">
          <SelectField
            label="Show"
            name="filter"
            value={filter}
            onChange={(event) => setParams({ filter: event.currentTarget.value })}
            options={CONVERSATION_FILTERS.map((value) => ({
              value,
              label: FILTER_LABELS[value],
            }))}
          />
          {list.isPending ? (
            <LoadingState label="Loading conversations" />
          ) : list.isError ? (
            <ErrorState
              title="Conversations could not be loaded"
              action={<Button onClick={() => void list.refetch()}>Try again</Button>}
            />
          ) : items.length === 0 ? (
            <EmptyState
              title={filter === 'open' ? 'No open conversations' : 'Nothing here'}
              description={
                filter === 'open'
                  ? 'Texts and website chats from customers appear here.'
                  : 'Choose "Open" to see every open conversation.'
              }
            />
          ) : (
            <>
              <Table
                caption="Conversations"
                columns={['Customer', 'Last message', 'Who is answering', 'Assigned to', 'When']}
              >
                {items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <Link className="qr-link" to={`/t/${membership.tenantId}/inbox/${item.id}`}>
                        {item.contactName}
                      </Link>
                      <div className="qr-muted">{CONVERSATION_CHANNEL_LABELS[item.channel]}</div>
                    </td>
                    <td>
                      {item.unreadCount > 0 ? (
                        <>
                          <Badge tone="info">{item.unreadCount} new</Badge>{' '}
                        </>
                      ) : null}
                      {item.lastMessagePreview ?? 'No messages yet'}
                    </td>
                    <td>
                      {item.needsReview && item.reviewReason ? (
                        <Badge tone={item.reviewReason === 'safety' ? 'danger' : 'warning'}>
                          {REVIEW_REASON_LABELS[item.reviewReason]}
                        </Badge>
                      ) : (
                        AI_MODE_LABELS[item.aiMode]
                      )}
                    </td>
                    <td>{item.assignedName ?? 'Nobody'}</td>
                    <td>{item.lastMessageAt ? formatDateTime(item.lastMessageAt) : ''}</td>
                  </tr>
                ))}
              </Table>
              {list.hasNextPage ? (
                <div>
                  <Button
                    onClick={() => void list.fetchNextPage()}
                    loading={list.isFetchingNextPage}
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
