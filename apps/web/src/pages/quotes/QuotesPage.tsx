import {
  priceItemListSchema,
  QUOTE_STATUS_LABELS,
  QUOTE_STATUSES,
  quoteDetailSchema,
  quoteListSchema,
  type Estimate,
  type QuoteStatus,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  Table,
  TextAreaField,
  type Tone,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { apiRequest, newRequestKey } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDate } from '../../lib/format';
import { formatMoney } from '../../lib/money';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';
import { emptyRow, EstimateCard, LinesEditor, toLines, type LineRow } from './QuoteLines';

export const QUOTE_TONES: Record<QuoteStatus, Tone> = {
  draft: 'neutral',
  pending_approval: 'warning',
  approved: 'info',
  sent: 'info',
  accepted: 'success',
  rejected: 'danger',
  expired: 'neutral',
};

/** Every quote of the business, newest first. */
export function QuotesPage() {
  const { membership, base, key } = useTenantApi();
  const allowed = can(membership, 'quotes:read');
  const [status, setStatus] = useState('');
  const quotes = useQuery({
    queryKey: key('quotes', status),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/quotes${status ? `?status=${status}` : ''}`, {
        schema: quoteListSchema,
        signal,
      }),
  });
  if (!allowed) return <NoAccess />;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Quotes"
        description="Written prices sent to customers, and their answers."
      />
      <SelectField
        label="Show"
        value={status}
        onChange={(event) => setStatus(event.target.value)}
        options={[
          { value: '', label: 'All quotes' },
          ...QUOTE_STATUSES.map((value) => ({ value, label: QUOTE_STATUS_LABELS[value] })),
        ]}
      />
      {quotes.isPending ? (
        <LoadingState label="Loading quotes" />
      ) : quotes.isError ? (
        <ErrorState
          title="Quotes could not be loaded"
          action={<Button onClick={() => void quotes.refetch()}>Try again</Button>}
        />
      ) : quotes.data.items.length === 0 ? (
        <EmptyState
          title={status ? 'No quotes with this status' : 'No quotes yet'}
          description="Start a quote from a lead: open the lead and choose Write a quote."
        />
      ) : (
        <Table caption="Quotes" columns={['Quote', 'Customer', 'Total', 'Status', 'Open until']}>
          {quotes.data.items.map((quote) => (
            <tr key={quote.id}>
              <td>
                <Link className="qr-link" to={`/t/${membership.tenantId}/quotes/${quote.id}`}>
                  Quote {quote.number}
                </Link>
              </td>
              <td>{quote.contactName}</td>
              <td>{formatMoney(quote.totalCents, quote.currency)}</td>
              <td>
                <Badge tone={QUOTE_TONES[quote.status]}>{QUOTE_STATUS_LABELS[quote.status]}</Badge>
                {quote.needsApproval && quote.status === 'draft' ? ' Needs approval' : ''}
              </td>
              <td>{quote.validUntil ? formatDate(quote.validUntil) : ''}</td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}

/** Starts a quote for one lead: an optional estimate first, then the lines the customer will see. */
export function NewQuotePage() {
  const { membership, base, key } = useTenantApi();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const leadId = search.get('leadId') ?? '';
  const allowed = can(membership, 'quotes:write');
  const [rows, setRows] = useState<LineRow[]>(() => [emptyRow()]);
  const [notes, setNotes] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  // One key per visit to the page: pressing the button twice makes one quote.
  const [requestKey] = useState(() => newRequestKey('quote'));

  const prices = useQuery({
    queryKey: key('price-items'),
    enabled: allowed && can(membership, 'pricing:read'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/price-items`, { schema: priceItemListSchema, signal }),
  });
  const create = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/quotes`, { method: 'POST', body, schema: quoteDetailSchema }),
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: key('quotes') });
      await navigate(`/t/${membership.tenantId}/quotes/${data.quote.id}`);
    },
  });

  if (!allowed) return <NoAccess />;
  if (!/^[0-9a-f-]{36}$/.test(leadId)) {
    return (
      <ErrorState
        title="Choose a lead first"
        description="A quote is written for one lead. Open the lead and choose Write a quote."
      />
    );
  }
  const priceItems = prices.data?.items ?? [];
  const submit = () => {
    const result = toLines(rows);
    if ('problem' in result) {
      setProblem(result.problem);
      return;
    }
    setProblem(null);
    create.mutate({
      leadId,
      lines: result.lines,
      notes: notes.trim() === '' ? null : notes,
      estimateId: estimate?.id ?? null,
      idempotencyKey: requestKey,
    });
  };

  return (
    <div className="qr-stack">
      <PageHeader
        title="Write a quote"
        description="The quote is saved as a draft. Nothing reaches the customer until you send it."
        actions={
          <Link className="qr-link" to={`/t/${membership.tenantId}/leads/${leadId}`}>
            Back to the lead
          </Link>
        }
      />
      <EstimateCard base={base} leadId={leadId} priceItems={priceItems} onEstimate={setEstimate} />
      <Card title="Quote lines">
        <div className="qr-stack">
          {problem ? <Alert tone="danger">{problem}</Alert> : null}
          {create.isError ? <Alert tone="danger">{errorMessage(create.error)}</Alert> : null}
          <LinesEditor rows={rows} onChange={setRows} priceItems={priceItems} />
          <TextAreaField
            label="Note for the customer"
            value={notes}
            maxLength={1000}
            onChange={(event) => setNotes(event.target.value)}
            hint="Shown under the lines. For example what is included, or how long the work takes."
          />
          <div>
            <Button variant="primary" loading={create.isPending} onClick={submit}>
              Save as a draft
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}
