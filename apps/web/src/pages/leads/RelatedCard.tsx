import {
  APPOINTMENT_STATUS_LABELS,
  CONVERSATION_CHANNEL_LABELS,
  conversationDetailSchema,
  leadRelatedSchema,
  QUOTE_STATUS_LABELS,
} from '@quotering/shared';
import { Alert, Badge, Button, Card, ErrorState, LoadingState, TextAreaField } from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { formatMoney } from '../../lib/money';
import { formatVisit, STATUS_TONES } from '../../lib/schedule';
import { can } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';
import { QUOTE_TONES } from '../quotes/tones';

/** The customer's quotes, visits and conversations, and a way to text them. */
export function RelatedCard({ leadId, hasPhone }: { leadId: string; hasPhone: boolean }) {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [writing, setWriting] = useState(false);
  const [body, setBody] = useState('');
  const link = (path: string) => `/t/${membership.tenantId}/${path}`;

  const related = useQuery({
    queryKey: key('leads', leadId, 'related'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/leads/${leadId}/related`, { schema: leadRelatedSchema, signal }),
  });
  const send = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/leads/${leadId}/messages`, {
        method: 'POST',
        body: { body },
        schema: conversationDetailSchema,
      }),
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: key('conversations') });
      // The conversation shows whether the text could go out, and any answer.
      await navigate(link(`inbox/${data.conversation.id}`));
    },
  });

  return (
    <Card title="Quotes, visits and messages">
      <div className="qr-stack">
        {related.isPending ? (
          <LoadingState label="Loading quotes, visits and messages" />
        ) : related.isError ? (
          <ErrorState
            title="Quotes, visits and messages could not be loaded"
            action={<Button onClick={() => void related.refetch()}>Try again</Button>}
          />
        ) : (
          <dl className="qr-details">
            <dt>Quotes</dt>
            <dd>
              {related.data.quotes.length === 0 ? 'None' : null}
              {related.data.quotes.map((quote) => (
                <div key={quote.id}>
                  <Link className="qr-link" to={link(`quotes/${quote.id}`)}>
                    Quote {quote.number}
                  </Link>{' '}
                  {formatMoney(quote.totalCents, quote.currency)}{' '}
                  <Badge tone={QUOTE_TONES[quote.status]}>
                    {QUOTE_STATUS_LABELS[quote.status]}
                  </Badge>
                </div>
              ))}
            </dd>
            <dt>Visits</dt>
            <dd>
              {related.data.visits.length === 0 ? 'None' : null}
              {related.data.visits.map((visit) => (
                <div key={visit.id}>
                  <Link className="qr-link" to={link(`calendar/${visit.id}`)}>
                    {formatVisit(visit.startsAt, visit.timeZone)}
                  </Link>{' '}
                  {visit.serviceName ?? 'Visit'}{' '}
                  <Badge tone={STATUS_TONES[visit.status]}>
                    {APPOINTMENT_STATUS_LABELS[visit.status]}
                  </Badge>
                </div>
              ))}
            </dd>
            <dt>Conversations</dt>
            <dd>
              {related.data.conversations.length === 0 ? 'None' : null}
              {related.data.conversations.map((item) => (
                <div key={item.id}>
                  <Link className="qr-link" to={link(`inbox/${item.id}`)}>
                    {CONVERSATION_CHANNEL_LABELS[item.channel]}
                  </Link>{' '}
                  {item.lastMessageAt ? formatDateTime(item.lastMessageAt) : 'No messages yet'}{' '}
                  {item.unreadCount > 0 ? <Badge tone="info">{item.unreadCount} new</Badge> : null}
                </div>
              ))}
            </dd>
          </dl>
        )}
        {can(membership, 'conversations:write') && hasPhone ? (
          writing ? (
            <form
              className="qr-form"
              aria-label="Send a text"
              onSubmit={(event) => {
                event.preventDefault();
                if (body.trim() !== '') send.mutate();
              }}
            >
              {send.isError ? <Alert tone="danger">{errorMessage(send.error)}</Alert> : null}
              <TextAreaField
                label="Message"
                rows={3}
                maxLength={1000}
                value={body}
                onChange={(event) => setBody(event.target.value)}
                hint="Sent as a text from your business number. You then answer this conversation, not the assistant."
              />
              <div className="qr-row">
                <Button type="submit" variant="primary" loading={send.isPending}>
                  Send text
                </Button>
                <Button variant="ghost" onClick={() => setWriting(false)}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <div>
              <Button onClick={() => setWriting(true)}>Send a text</Button>
            </div>
          )
        ) : null}
      </div>
    </Card>
  );
}
