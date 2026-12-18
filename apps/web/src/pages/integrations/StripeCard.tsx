import { okResponseSchema, paymentConnectionSchema } from '@quotering/shared';
import { Alert, Button, Card, ConfirmButton, LoadingState, TextField } from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { can } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

/** The business's own Stripe account, for taking payment of accepted quotes. */
export function StripeCard() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const manage = can(membership, 'integrations:manage');
  const [secretKey, setSecretKey] = useState('');
  const [webhookSecret, setWebhookSecret] = useState('');
  const connection = useQuery({
    queryKey: key('payment-connection'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/payment-connection`, { schema: paymentConnectionSchema, signal }),
  });
  const save = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/payment-connection`, {
        method: 'PUT',
        body: { secretKey, webhookSecret },
        schema: paymentConnectionSchema,
      }),
    onSuccess: (data) => {
      setSecretKey('');
      setWebhookSecret('');
      queryClient.setQueryData(key('payment-connection'), data);
    },
  });
  const remove = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/payment-connection`, { method: 'DELETE', schema: okResponseSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key('payment-connection') }),
  });

  return (
    <Card title="Stripe payments">
      {connection.isPending ? (
        <LoadingState label="Loading payment settings" />
      ) : connection.isError ? (
        <p className="qr-muted">Payment settings could not be loaded.</p>
      ) : !connection.data.available ? (
        <p className="qr-muted">Payments are not set up on this server.</p>
      ) : (
        <div className="qr-stack">
          <p className="qr-muted">
            Customers pay accepted quotes on a Stripe page, into your own Stripe account. A payment
            counts as paid only when Stripe confirms it.
          </p>
          {connection.data.connected ? (
            <dl className="qr-facts">
              <dt>Key in use</dt>
              <dd>
                <code>{connection.data.keyHint}</code>
                {connection.data.liveMode ? '' : ' (test mode)'}
              </dd>
              <dt>Connected</dt>
              <dd>
                {connection.data.connectedAt ? formatDateTime(connection.data.connectedAt) : ''}
              </dd>
            </dl>
          ) : null}
          <p>
            In Stripe, add a webhook endpoint for <code>checkout.session.completed</code>,{' '}
            <code>checkout.session.async_payment_succeeded</code> and{' '}
            <code>checkout.session.expired</code> at:
          </p>
          <p>
            <code>{connection.data.webhookUrl}</code>
          </p>
          {manage ? (
            <form
              className="qr-stack"
              onSubmit={(event) => {
                event.preventDefault();
                save.mutate();
              }}
            >
              {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
              {save.isSuccess ? <p role="status">Saved. The key will not be shown again.</p> : null}
              <TextField
                label="Restricted key"
                type="password"
                autoComplete="off"
                value={secretKey}
                onChange={(event) => setSecretKey(event.target.value)}
                hint="A restricted key with write access to Checkout Sessions only."
                required
              />
              <TextField
                label="Webhook signing secret"
                type="password"
                autoComplete="off"
                value={webhookSecret}
                onChange={(event) => setWebhookSecret(event.target.value)}
                hint="Starts with whsec_. Shown in Stripe on the endpoint's page."
                required
              />
              <div className="qr-row">
                <Button type="submit" loading={save.isPending}>
                  {connection.data.connected ? 'Replace key' : 'Connect Stripe'}
                </Button>
                {connection.data.connected ? (
                  <ConfirmButton
                    question="Disconnect Stripe? Open payment links stop being confirmed."
                    confirmLabel="Disconnect"
                    variant="danger"
                    loading={remove.isPending}
                    onConfirm={() => remove.mutate()}
                  >
                    Disconnect
                  </ConfirmButton>
                ) : null}
              </div>
            </form>
          ) : null}
        </div>
      )}
    </Card>
  );
}
