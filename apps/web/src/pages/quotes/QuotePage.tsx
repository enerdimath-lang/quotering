import {
  priceItemListSchema,
  QUOTE_STATUS_LABELS,
  quoteDetailSchema,
  sendQuoteResponseSchema,
  type QuoteDetail,
  type QuoteVersion,
  type SendQuoteResponse,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmButton,
  ErrorState,
  LoadingState,
  PageHeader,
  Table,
  TextAreaField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError, apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDate, formatDateTime, notSentReason } from '../../lib/format';
import { formatMoney } from '../../lib/money';
import { can, hasFeature, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';
import { PaymentsCard } from './PaymentsCard';
import { LinesEditor, rowsFrom, toLines, type LineRow } from './QuoteLines';
import { QUOTE_TONES } from './QuotesPage';

/** The lines and totals of one version, as the customer sees them. */
export function VersionTable({
  version,
  currency,
  caption,
}: {
  version: Pick<QuoteVersion, 'lines' | 'subtotalCents' | 'taxCents' | 'totalCents'>;
  currency: string | null;
  caption: string;
}) {
  return (
    <Table caption={caption} columns={['Work or item', 'Quantity', 'Price each', 'Amount']}>
      {version.lines.map((line, index) => (
        <tr key={index}>
          <td>{line.description}</td>
          <td>{line.quantity}</td>
          <td>{formatMoney(line.unitAmountCents, currency)}</td>
          <td>{formatMoney(line.totalCents, currency)}</td>
        </tr>
      ))}
      <tr>
        <th scope="row" colSpan={3}>
          Subtotal
        </th>
        <td>{formatMoney(version.subtotalCents, currency)}</td>
      </tr>
      <tr>
        <th scope="row" colSpan={3}>
          Tax
        </th>
        <td>{formatMoney(version.taxCents, currency)}</td>
      </tr>
      <tr>
        <th scope="row" colSpan={3}>
          Total
        </th>
        <td>
          <strong>{formatMoney(version.totalCents, currency)}</strong>
        </td>
      </tr>
    </Table>
  );
}

const DELIVERY_TEXT: Record<SendQuoteResponse['delivery'], string> = {
  queued: 'A text with the link is on its way to the customer.',
  blocked:
    'No text was sent: the customer has not agreed to texts, or has opted out. Pass the link on yourself.',
  no_channel: 'No text was sent: there is no number to text from or to. Pass the link on yourself.',
};

/** One quote: what it says, where it stands, and what can be done with it. */
export function QuotePage() {
  const { quoteId = '' } = useParams();
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'quotes:read');
  const canWrite = can(membership, 'quotes:write');
  const canApprove = can(membership, 'quotes:approve');
  const [editing, setEditing] = useState<{ rows: LineRow[]; notes: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<SendQuoteResponse | null>(null);

  const detail = useQuery({
    queryKey: key('quote', quoteId),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/quotes/${quoteId}`, { schema: quoteDetailSchema, signal }),
  });
  const prices = useQuery({
    queryKey: key('price-items'),
    enabled: allowed && canWrite && editing !== null && can(membership, 'pricing:read'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/price-items`, { schema: priceItemListSchema, signal }),
  });
  const store = (data: QuoteDetail) => {
    queryClient.setQueryData(key('quote', quoteId), data);
    return queryClient.invalidateQueries({ queryKey: key('quotes'), exact: false });
  };
  const act = useMutation({
    mutationFn: (action: 'request-approval' | 'approve') =>
      apiRequest(`${base}/quotes/${quoteId}/${action}`, {
        method: 'POST',
        body: {},
        schema: quoteDetailSchema,
      }),
    onSuccess: store,
  });
  const send = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/quotes/${quoteId}/send`, {
        method: 'POST',
        body: {},
        schema: sendQuoteResponseSchema,
      }),
    onSuccess: (data) => {
      setSent(data);
      // The page shows the quote as sent at once, so a second click is a deliberate re-send.
      queryClient.setQueryData<QuoteDetail>(key('quote', quoteId), (old) =>
        old ? { ...old, quote: data.quote } : old,
      );
      return queryClient.invalidateQueries({ queryKey: key('quotes'), exact: false });
    },
  });
  const revise = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/quotes/${quoteId}`, { method: 'PUT', body, schema: quoteDetailSchema }),
    onSuccess: (data) => {
      setEditing(null);
      setSent(null);
      return store(data);
    },
  });

  if (!allowed) return <NoAccess />;
  if (detail.isPending) return <LoadingState label="Loading the quote" />;
  if (detail.isError) {
    const missing = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <ErrorState
        title={missing ? 'This quote does not exist' : 'The quote could not be loaded'}
        action={
          missing ? undefined : <Button onClick={() => void detail.refetch()}>Try again</Button>
        }
      />
    );
  }

  const { quote, versions } = detail.data;
  const [current, ...earlier] = versions;
  if (!current) return <ErrorState title="The quote could not be loaded" />;
  const open = quote.status !== 'accepted';
  // A declined quote can be changed, which makes it a draft again, but not re-sent as it is.
  const sendable = ['draft', 'approved', 'sent', 'expired'].includes(quote.status);
  const failure = act.error ?? send.error;

  const saveRevision = () => {
    if (!editing) return;
    const result = toLines(editing.rows);
    if ('problem' in result) {
      setProblem(result.problem);
      return;
    }
    setProblem(null);
    revise.mutate({
      lines: result.lines,
      notes: editing.notes.trim() === '' ? null : editing.notes,
    });
  };

  return (
    <div className="qr-stack">
      <PageHeader
        title={`Quote ${quote.number} for ${quote.contactName}`}
        description={`Version ${quote.version}. ${formatMoney(quote.totalCents, quote.currency)} in total.`}
        actions={
          <Link className="qr-link" to={`/t/${membership.tenantId}/leads/${quote.leadId}`}>
            Open the lead
          </Link>
        }
      />
      <p>
        <Badge tone={QUOTE_TONES[quote.status]}>{QUOTE_STATUS_LABELS[quote.status]}</Badge>{' '}
        {quote.status === 'sent' && quote.validUntil
          ? `Sent ${quote.sentAt ? formatDate(quote.sentAt) : ''}, open until ${formatDate(quote.validUntil)}.`
          : null}
        {quote.status === 'expired' ? 'The customer did not answer in time.' : null}
        {quote.decidedAt ? `Answered ${formatDateTime(quote.decidedAt)}.` : null}
        {quote.approvedByName ? ` Approved by ${quote.approvedByName}.` : null}
      </p>
      {quote.declineReason ? (
        <Alert tone="info" title="The customer's reason for declining">
          {quote.declineReason}
        </Alert>
      ) : null}
      {quote.needsApproval ? (
        <Alert tone="warning" title="This quote needs approval before it can be sent">
          Its total is above the limit in your pricing rules.
          {canApprove ? '' : ' An owner or admin can approve it.'}
        </Alert>
      ) : null}
      {failure ? <Alert tone="danger">{errorMessage(failure)}</Alert> : null}
      {sent ? (
        <Alert tone="success" title="The quote is sent">
          <p>
            {sent.delivery === 'blocked'
              ? `No text was sent: ${notSentReason(sent.blockedReason)}. Pass the link on yourself.`
              : DELIVERY_TEXT[sent.delivery]}
          </p>
          <p>
            The customer&apos;s link, shown only now: <code>{sent.link}</code>
          </p>
        </Alert>
      ) : null}

      {quote.status === 'accepted' && hasFeature(membership, 'payments') ? (
        <PaymentsCard quoteId={quote.id} />
      ) : null}

      <Card title={editing ? 'Change the quote' : 'What the customer sees'}>
        {editing ? (
          <div className="qr-stack">
            {problem ? <Alert tone="danger">{problem}</Alert> : null}
            {revise.isError ? <Alert tone="danger">{errorMessage(revise.error)}</Alert> : null}
            <p className="qr-muted">
              Saving makes version {quote.version + 1}. The quote goes back to a draft, and a link
              already sent stops working until you send it again.
            </p>
            <LinesEditor
              rows={editing.rows}
              onChange={(rows) => setEditing({ ...editing, rows })}
              priceItems={prices.data?.items ?? []}
            />
            <TextAreaField
              label="Note for the customer"
              value={editing.notes}
              maxLength={1000}
              onChange={(event) => setEditing({ ...editing, notes: event.target.value })}
            />
            <div className="qr-row">
              <Button variant="primary" loading={revise.isPending} onClick={saveRevision}>
                Save as a new version
              </Button>
              <Button variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div className="qr-stack">
            <VersionTable
              version={current}
              currency={quote.currency}
              caption={`Quote ${quote.number}, version ${current.version}`}
            />
            {current.notes ? <p>{current.notes}</p> : null}
            <p className="qr-muted">
              Written {formatDateTime(current.createdAt)}
              {current.createdByName ? ` by ${current.createdByName}` : ''}, with pricing rules
              version {current.rulesVersion}.
            </p>
            {canWrite && open ? (
              <div className="qr-row">
                {quote.needsApproval && quote.status === 'draft' ? (
                  <Button loading={act.isPending} onClick={() => act.mutate('request-approval')}>
                    Ask for approval
                  </Button>
                ) : null}
                {quote.needsApproval && canApprove ? (
                  <Button
                    variant="primary"
                    loading={act.isPending}
                    onClick={() => act.mutate('approve')}
                  >
                    Approve this quote
                  </Button>
                ) : null}
                {sendable && !quote.needsApproval ? (
                  <ConfirmButton
                    variant="primary"
                    question={
                      quote.status === 'sent'
                        ? 'Send again? The link sent before stops working.'
                        : `Send this quote to ${quote.contactName}?`
                    }
                    confirmLabel="Send"
                    loading={send.isPending}
                    onConfirm={() => send.mutate()}
                  >
                    {quote.status === 'draft' || quote.status === 'approved'
                      ? 'Send to the customer'
                      : 'Send again'}
                  </ConfirmButton>
                ) : null}
                <Button
                  onClick={() => {
                    setProblem(null);
                    setEditing({ rows: rowsFrom(current.lines), notes: current.notes ?? '' });
                  }}
                >
                  Change the quote
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </Card>

      {earlier.length > 0 ? (
        <Card title="Earlier versions">
          <div className="qr-stack">
            {earlier.map((version) => (
              <details className="qr-details" key={version.version}>
                <summary>
                  Version {version.version}: {formatMoney(version.totalCents, quote.currency)},
                  written {formatDateTime(version.createdAt)}
                  {version.createdByName ? ` by ${version.createdByName}` : ''}
                </summary>
                <VersionTable
                  version={version}
                  currency={quote.currency}
                  caption={`Quote ${quote.number}, version ${version.version}`}
                />
                {version.notes ? <p>{version.notes}</p> : null}
              </details>
            ))}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
