import {
  AI_MODE_LABELS,
  BLOCK_REASON_LABELS,
  CONVERSATION_CHANNEL_LABELS,
  conversationDetailSchema,
  CUSTOMER_TYPE_LABELS,
  idSchema,
  INTENT_LABELS,
  MAX_MESSAGE_LENGTH,
  MESSAGE_STATUS_LABELS,
  QUALIFICATION_STATUS_LABELS,
  REVIEW_REASON_LABELS,
  URGENCY_LABELS,
  type AiMode,
  type ConversationDetail,
  type ConversationMessage,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  TextAreaField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { z } from 'zod';
import { ApiError, apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { formatDateTime, notSentReason } from '../../lib/format';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const assigneesSchema = z.object({
  items: z.array(z.object({ membershipId: idSchema, name: z.string() })),
});
const okSchema = z.object({ ok: z.literal(true) });

/** How often an open conversation asks for new messages. */
export const CONVERSATION_REFRESH_MS = 5_000;

/** Who wrote a message, in words. */
export function describeAuthor(message: ConversationMessage, customer: string): string {
  switch (message.author) {
    case 'customer':
      return customer;
    case 'assistant':
      return 'Assistant';
    case 'staff':
      return message.authorName ?? 'Team member';
    default:
      return 'Automatic message';
  }
}

/** What happened to a message we sent, when it is worth saying. */
export function describeDelivery(message: ConversationMessage): string | null {
  if (message.direction === 'inbound' || message.status === 'sent') return null;
  if (message.status === 'blocked') {
    return message.blockedReason
      ? `Not sent. ${BLOCK_REASON_LABELS[message.blockedReason]}.`
      : 'Not sent';
  }
  return MESSAGE_STATUS_LABELS[message.status];
}

export function ConversationPage() {
  const { conversationId = '' } = useParams();
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'conversations:read');
  const canWrite = can(membership, 'conversations:write');
  const path = `${base}/conversations/${conversationId}`;
  const queryKey = key('conversations', 'detail', conversationId);
  const composer = useRef<HTMLFormElement>(null);

  const detail = useQuery({
    queryKey,
    enabled: allowed,
    refetchInterval: CONVERSATION_REFRESH_MS,
    queryFn: ({ signal }) => apiRequest(path, { schema: conversationDetailSchema, signal }),
  });
  const assignees = useQuery({
    queryKey: key('conversations', 'assignees'),
    enabled: allowed && canWrite,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/conversations/assignees`, { schema: assigneesSchema, signal }),
  });

  const settle = (data: ConversationDetail) => {
    queryClient.setQueryData(queryKey, data);
    return queryClient.invalidateQueries({ queryKey: key('conversations') });
  };
  const change = useMutation({
    mutationFn: (request: { method: 'POST' | 'PUT'; suffix: string; body: unknown }) =>
      apiRequest(`${path}/${request.suffix}`, {
        method: request.method,
        body: request.body,
        schema: conversationDetailSchema,
      }),
    onSuccess: settle,
  });
  const [heldBack, setHeldBack] = useState<string | null>(null);
  const reply = useMutation({
    mutationFn: (body: string) =>
      apiRequest(`${path}/messages`, {
        method: 'POST',
        body: { body },
        schema: conversationDetailSchema,
      }),
    onSuccess: (data) => {
      composer.current?.reset();
      // A reply the sending rules held back is said out loud, not only shown in the thread.
      const mine = data.messages.filter((message) => message.author === 'staff').at(-1);
      setHeldBack(mine?.status === 'blocked' ? notSentReason(mine.blockedReason) : null);
      return settle(data);
    },
  });

  // Opening a conversation with new messages marks them as seen.
  const unread = detail.data?.conversation.unreadCount ?? 0;
  const markRead = useMutation({
    mutationFn: () => apiRequest(`${path}/read`, { method: 'POST', schema: okSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key('conversations') }),
  });
  const { mutate: sendRead, isPending: marking } = markRead;
  useEffect(() => {
    if (canWrite && unread > 0 && !marking) sendRead();
  }, [canWrite, unread, marking, sendRead]);

  if (!allowed) return <NoAccess />;
  if (detail.isPending) return <LoadingState label="Loading conversation" />;
  // Only when there is nothing to show. A refresh that fails while the conversation is on screen
  // must not replace it: the person may be half way through writing a reply.
  if (!detail.data) {
    const missing = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <ErrorState
        title={
          missing ? 'This conversation does not exist' : 'The conversation could not be loaded'
        }
        action={
          missing ? (
            <Link className="qr-link" to={`/t/${membership.tenantId}/inbox`}>
              Back to the inbox
            </Link>
          ) : (
            <Button onClick={() => void detail.refetch()}>Try again</Button>
          )
        }
      />
    );
  }

  const { conversation, messages, qualification, lead } = detail.data;
  const closed = conversation.status === 'closed';
  const setMode = (mode: AiMode) =>
    change.mutate({ method: 'PUT', suffix: 'ai-mode', body: { mode } });
  const onReply = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const body = (formValues(event.currentTarget).body ?? '').trim();
    if (body !== '') reply.mutate(body);
  };
  const brief = qualification?.brief;

  return (
    <div className="qr-stack">
      <PageHeader
        title={conversation.contactName}
        description={[
          CONVERSATION_CHANNEL_LABELS[conversation.channel],
          conversation.address,
          closed ? 'Closed' : AI_MODE_LABELS[conversation.aiMode],
        ]
          .filter(Boolean)
          .join(' · ')}
      />
      <p>
        <Link className="qr-link" to={`/t/${membership.tenantId}/inbox`}>
          Back to the inbox
        </Link>
      </p>
      {conversation.needsReview && conversation.reviewReason ? (
        <Alert tone={conversation.reviewReason === 'safety' ? 'danger' : 'warning'}>
          This conversation needs a person: {REVIEW_REASON_LABELS[conversation.reviewReason]}.
        </Alert>
      ) : null}
      {detail.isError ? (
        <Alert tone="warning">
          New messages could not be loaded just now. What you see may be out of date.
        </Alert>
      ) : null}
      {change.isError ? <Alert tone="danger">{errorMessage(change.error)}</Alert> : null}
      {heldBack ? (
        <Alert tone="warning" title="Your reply was not sent">
          {heldBack}.
        </Alert>
      ) : null}

      <Card title="Messages">
        <div className="qr-stack">
          {messages.length === 0 ? (
            <p className="qr-muted">No messages yet.</p>
          ) : (
            <ol className="qr-thread" aria-label="Messages, oldest first" aria-live="polite">
              {messages.map((message) => {
                const delivery = describeDelivery(message);
                const problem = ['blocked', 'failed', 'unconfirmed'].includes(message.status);
                return (
                  <li
                    key={message.id}
                    className={[
                      'qr-thread__item',
                      message.direction === 'outbound' ? 'qr-thread__item--out' : '',
                      problem ? 'qr-thread__item--problem' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <p className="qr-thread__meta">
                      {describeAuthor(message, conversation.contactName)} ·{' '}
                      {formatDateTime(message.createdAt)}
                      {delivery ? ` · ${delivery}` : ''}
                    </p>
                    <p className="qr-thread__body">{message.body}</p>
                  </li>
                );
              })}
            </ol>
          )}
          {canWrite && !closed ? (
            <form ref={composer} className="qr-form" onSubmit={onReply} noValidate>
              {reply.isError ? <Alert tone="danger">{errorMessage(reply.error)}</Alert> : null}
              <TextAreaField
                label="Your reply"
                name="body"
                rows={3}
                maxLength={MAX_MESSAGE_LENGTH}
                required
                hint={
                  conversation.aiMode === 'active'
                    ? 'Sending a reply takes the conversation over from the assistant.'
                    : undefined
                }
                error={fieldErrors(reply.error).body}
              />
              <div>
                <Button type="submit" variant="primary" loading={reply.isPending}>
                  Send reply
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      </Card>

      {canWrite ? (
        <Card title="Who is answering">
          <div className="qr-stack">
            <p>{closed ? 'This conversation is closed.' : AI_MODE_LABELS[conversation.aiMode]}</p>
            <div className="qr-row">
              {!closed && conversation.aiMode !== 'human' ? (
                <Button onClick={() => setMode('human')} loading={change.isPending}>
                  Take over
                </Button>
              ) : null}
              {!closed && conversation.aiMode === 'active' ? (
                <Button onClick={() => setMode('paused')} loading={change.isPending}>
                  Pause the assistant
                </Button>
              ) : null}
              {!closed && conversation.aiMode !== 'active' ? (
                <Button onClick={() => setMode('active')} loading={change.isPending}>
                  Hand back to the assistant
                </Button>
              ) : null}
              <Button
                onClick={() =>
                  change.mutate({
                    method: 'PUT',
                    suffix: 'status',
                    body: { status: closed ? 'open' : 'closed' },
                  })
                }
                loading={change.isPending}
              >
                {closed ? 'Reopen conversation' : 'Close conversation'}
              </Button>
            </div>
            <SelectField
              label="Assigned to"
              name="assignee"
              value={conversation.assignedMembershipId ?? ''}
              onChange={(event) =>
                change.mutate({
                  method: 'PUT',
                  suffix: 'assignee',
                  body: { membershipId: event.currentTarget.value || null },
                })
              }
              options={[
                { value: '', label: 'Nobody' },
                ...(assignees.data?.items ?? []).map((member) => ({
                  value: member.membershipId,
                  label: member.name,
                })),
              ]}
            />
          </div>
        </Card>
      ) : null}

      <Card title="Job details so far">
        {qualification && brief ? (
          <div className="qr-stack">
            <p>
              <Badge tone={qualification.status === 'qualified' ? 'success' : 'info'}>
                {QUALIFICATION_STATUS_LABELS[qualification.status]}
              </Badge>
            </p>
            {qualification.summary ? <p>{qualification.summary}</p> : null}
            <dl className="qr-facts">
              <dt>Service</dt>
              <dd>{brief.serviceName ?? 'Not known yet'}</dd>
              <dt>Request</dt>
              <dd>{brief.intent ? INTENT_LABELS[brief.intent] : 'Not known yet'}</dd>
              <dt>Urgency</dt>
              <dd>{brief.urgency ? URGENCY_LABELS[brief.urgency] : 'Not known yet'}</dd>
              <dt>Customer</dt>
              <dd>
                {brief.customerType ? CUSTOMER_TYPE_LABELS[brief.customerType] : 'Not known yet'}
              </dd>
              <dt>Postal code</dt>
              <dd>
                {brief.postalCode ?? 'Not known yet'}
                {brief.inServiceArea === false ? ' (outside your service area)' : ''}
                {brief.inServiceArea === true ? ' (in your service area)' : ''}
              </dd>
              {brief.budget ? (
                <>
                  <dt>Budget, in their words</dt>
                  <dd>{brief.budget}</dd>
                </>
              ) : null}
              {brief.answers.map((answer) => (
                <FactRow key={answer.question} term={answer.question} value={answer.answer} />
              ))}
            </dl>
            {brief.missing.length > 0 ? (
              <div>
                <p className="qr-muted">Still to find out:</p>
                <ul>
                  {brief.missing.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : (
          <p className="qr-muted">
            The assistant has not worked on this conversation, so nothing has been collected.
          </p>
        )}
        {lead && can(membership, 'leads:read') ? (
          <p>
            <Link className="qr-link" to={`/t/${membership.tenantId}/leads/${lead.id}`}>
              Open the lead
            </Link>
          </p>
        ) : null}
      </Card>
    </div>
  );
}

function FactRow({ term, value }: { term: string; value: string }) {
  return (
    <>
      <dt>{term}</dt>
      <dd>{value}</dd>
    </>
  );
}
