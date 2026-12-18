import {
  PAYMENT_STATUS_LABELS,
  paymentConnectionSchema,
  paymentListSchema,
  requestPaymentResponseSchema,
} from '@quotering/shared';
import { Alert, Badge, Button, Card, CheckboxField, Table } from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { formatMoney } from '../../lib/money';
import { can } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const DELIVERY = {
  queued: 'The link is on its way to the customer by text.',
  blocked: 'The text was held back by the sending rules. Pass the link on yourself.',
  no_channel: 'There is no way to text this customer. Pass the link on yourself.',
  not_sent: 'No text was sent. Pass the link on yourself.',
} as const;

/** Payments of one accepted quote. Paid is shown only after Stripe confirms it. */
export function PaymentsCard({ quoteId }: { quoteId: string }) {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const [notify, setNotify] = useState(true);
  const list = useQuery({
    queryKey: key('payments', quoteId),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/payments?quoteId=${quoteId}`, { schema: paymentListSchema, signal }),
  });
  const connection = useQuery({
    queryKey: key('payment-connection'),
    enabled: can(membership, 'integrations:read'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/payment-connection`, { schema: paymentConnectionSchema, signal }),
  });
  const request = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/payments`, {
        method: 'POST',
        body: { quoteId, notify },
        schema: requestPaymentResponseSchema,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key('payments', quoteId) }),
  });
  const items = list.data?.items ?? [];
  const paid = items.some((payment) => payment.status === 'paid');

  return (
    <Card title="Payment">
      <div className="qr-stack">
        {connection.data && !connection.data.connected ? (
          <p className="qr-muted">
            Connect your Stripe account on the{' '}
            <Link className="qr-link" to={`/t/${membership.tenantId}/integrations`}>
              Integrations page
            </Link>{' '}
            to take payments.
          </p>
        ) : null}
        {request.isError ? <Alert tone="danger">{errorMessage(request.error)}</Alert> : null}
        {request.data ? (
          <Alert tone="success" title="Payment link ready">
            <p>{DELIVERY[request.data.delivery]}</p>
            {request.data.payment.url ? (
              <p>
                <code>{request.data.payment.url}</code>
              </p>
            ) : null}
          </Alert>
        ) : null}
        {items.length > 0 ? (
          <Table caption="Payments" columns={['Amount', 'Status', 'Asked', 'Paid']}>
            {items.map((payment) => (
              <tr key={payment.id}>
                <td>{formatMoney(payment.amountCents, payment.currency)}</td>
                <td>
                  <Badge tone={payment.status === 'paid' ? 'success' : 'neutral'}>
                    {PAYMENT_STATUS_LABELS[payment.status]}
                  </Badge>
                </td>
                <td>{formatDateTime(payment.createdAt)}</td>
                <td>{payment.paidAt ? formatDateTime(payment.paidAt) : ''}</td>
              </tr>
            ))}
          </Table>
        ) : (
          <p className="qr-muted">No payment asked for yet.</p>
        )}
        <p className="qr-muted">
          A payment shows as paid only when Stripe confirms it, not when the customer returns from
          the payment page.
        </p>
        {can(membership, 'quotes:write') && !paid ? (
          <div className="qr-stack">
            <CheckboxField
              label="Text the link to the customer"
              checked={notify}
              onChange={(event) => setNotify(event.target.checked)}
            />
            <div>
              <Button loading={request.isPending} onClick={() => request.mutate()}>
                Ask for payment
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
