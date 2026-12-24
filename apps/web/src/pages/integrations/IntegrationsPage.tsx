import {
  API_KEY_SCOPE_LABELS,
  API_KEY_SCOPES,
  apiKeyListSchema,
  createApiKeyResponseSchema,
  createWebhookResponseSchema,
  FIELD_MAPPINGS,
  INTEGRATION_PROVIDER_LABELS,
  integrationConnectionSchema,
  integrationConnectResponseSchema,
  okResponseSchema,
  syncRecordListSchema,
  WEBHOOK_EVENT_LABELS,
  WEBHOOK_EVENTS,
  webhookDeliveryListSchema,
  webhookEndpointListSchema,
  type ApiKeyScope,
  type IntegrationConnection,
  type WebhookEvent,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CheckboxField,
  ConfirmButton,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  Table,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { z } from 'zod';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { can, hasFeature, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';
import { StripeCard } from './StripeCard';

const connectionsSchema = z.object({ items: z.array(integrationConnectionSchema) });

const RETURN_MESSAGES: Record<string, { tone: 'success' | 'warning' | 'danger'; text: string }> = {
  connected: { tone: 'success', text: 'Jobber is connected. New leads will be copied there.' },
  cancelled: { tone: 'warning', text: 'Connecting was cancelled. Nothing was changed.' },
  refused: { tone: 'danger', text: 'Your role cannot connect other systems.' },
  failed: { tone: 'danger', text: 'Jobber did not give access. Please try again.' },
};

/** A secret shown once, with a plain warning that it will not be shown again. */
function OneTimeSecret({ title, value }: { title: string; value: string }) {
  return (
    <Alert tone="warning" title={title}>
      <p>Copy it now. It will not be shown again.</p>
      <p>
        <code>{value}</code>
      </p>
    </Alert>
  );
}

function Connection({ connection }: { connection: IntegrationConnection }) {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const manage = can(membership, 'integrations:manage');
  const label = INTEGRATION_PROVIDER_LABELS[connection.provider];
  const connect = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/integrations/${connection.provider}/connect`, {
        method: 'POST',
        schema: integrationConnectResponseSchema,
      }),
    onSuccess: (data) => window.location.assign(data.url),
  });
  const disconnect = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/integrations/${connection.provider}`, {
        method: 'DELETE',
        schema: okResponseSchema,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key('integrations') }),
  });
  const records = useQuery({
    queryKey: key('integrations', 'records'),
    enabled: connection.status !== 'not_connected',
    queryFn: ({ signal }) =>
      apiRequest(`${base}/integrations/sync-records`, { schema: syncRecordListSchema, signal }),
  });
  const retry = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/integrations/sync-records/${id}/retry`, {
        method: 'POST',
        schema: okResponseSchema,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key('integrations') }),
  });

  return (
    <Card title={label}>
      <div className="qr-stack">
        {!connection.available ? (
          <p className="qr-muted">
            Connecting to {label} is not set up on this server. An administrator needs to add the
            app's credentials first.
          </p>
        ) : connection.status === 'connected' || connection.status === 'broken' ? (
          <>
            {connection.status === 'broken' ? (
              <Alert tone="danger" title="The connection stopped working">
                {connection.problem ?? 'Connect again to continue copying leads.'}
              </Alert>
            ) : null}
            <dl className="qr-facts">
              <dt>Account</dt>
              <dd>{connection.account ?? 'Connected'}</dd>
              <dt>Connected by</dt>
              <dd>
                {connection.connectedByName ?? 'A former team member'}
                {connection.connectedAt ? `, ${formatDateTime(connection.connectedAt)}` : ''}
              </dd>
              <dt>Last copy</dt>
              <dd>
                {connection.lastSyncedAt ? formatDateTime(connection.lastSyncedAt) : 'None yet'}
              </dd>
              <dt>Waiting</dt>
              <dd>{connection.pending}</dd>
              <dt>Failed</dt>
              <dd>{connection.failed}</dd>
            </dl>
            {manage ? (
              <div className="qr-row">
                {connection.status === 'broken' ? (
                  <Button loading={connect.isPending} onClick={() => connect.mutate()}>
                    Connect again
                  </Button>
                ) : null}
                <ConfirmButton
                  question={`Disconnect ${label}? Leads already copied stay there.`}
                  confirmLabel="Disconnect"
                  variant="danger"
                  loading={disconnect.isPending}
                  onConfirm={() => disconnect.mutate()}
                >
                  Disconnect
                </ConfirmButton>
              </div>
            ) : null}
          </>
        ) : (
          <>
            <p>New leads are copied to {label} as a client and a request. Test leads are not.</p>
            {manage ? (
              <div>
                <Button
                  variant="primary"
                  loading={connect.isPending}
                  onClick={() => connect.mutate()}
                >
                  Connect {label}
                </Button>
              </div>
            ) : null}
          </>
        )}
        {connect.isError ? <Alert tone="danger">{errorMessage(connect.error)}</Alert> : null}
        {disconnect.isError ? <Alert tone="danger">{errorMessage(disconnect.error)}</Alert> : null}
        {retry.isError ? <Alert tone="danger">{errorMessage(retry.error)}</Alert> : null}

        <Table caption={`What is sent to ${label}`} columns={['From QuoteRing', `To ${label}`]}>
          {FIELD_MAPPINGS[connection.provider].map((row) => (
            <tr key={row.to}>
              <td>{row.from}</td>
              <td>{row.to}</td>
            </tr>
          ))}
        </Table>

        {records.data && records.data.items.length > 0 ? (
          <Table
            caption="Recent copies"
            columns={['Customer', 'Status', 'Attempts', 'Problem', '']}
          >
            {records.data.items.map((record) => (
              <tr key={record.id}>
                <td>{record.label}</td>
                <td>
                  <Badge
                    tone={
                      record.status === 'synced'
                        ? 'success'
                        : record.status === 'failed'
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    {record.status === 'synced'
                      ? 'Copied'
                      : record.status === 'failed'
                        ? 'Failed'
                        : 'Waiting'}
                  </Badge>
                </td>
                <td>{record.attempts}</td>
                <td>{record.lastError ?? ''}</td>
                <td>
                  {manage && record.status === 'failed' ? (
                    <Button
                      size="sm"
                      aria-label={`Send ${record.label} again`}
                      loading={retry.isPending && retry.variables === record.id}
                      onClick={() => retry.mutate(record.id)}
                    >
                      Send again
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </Table>
        ) : null}
      </div>
    </Card>
  );
}

function Deliveries({ endpointId }: { endpointId: string }) {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const deliveries = useQuery({
    queryKey: key('webhooks', endpointId),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/webhooks/${endpointId}/deliveries`, {
        schema: webhookDeliveryListSchema,
        signal,
      }),
  });
  const retry = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/webhook-deliveries/${id}/retry`, {
        method: 'POST',
        schema: okResponseSchema,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key('webhooks') }),
  });
  if (deliveries.isPending) return <LoadingState label="Loading notifications" />;
  if (deliveries.isError) return <p className="qr-muted">Notifications could not be loaded.</p>;
  if (deliveries.data.items.length === 0) return <p className="qr-muted">Nothing sent yet.</p>;
  return (
    <>
      {retry.isError ? <Alert tone="danger">{errorMessage(retry.error)}</Alert> : null}
      <Table caption="Recent notifications" columns={['Event', 'Status', 'Attempts', 'Answer', '']}>
        {deliveries.data.items.map((delivery) => (
          <tr key={delivery.id}>
            <td>{WEBHOOK_EVENT_LABELS[delivery.event]}</td>
            <td>
              {delivery.status === 'delivered'
                ? 'Delivered'
                : delivery.status === 'failed'
                  ? 'Failed'
                  : 'Waiting'}
            </td>
            <td>{delivery.attempts}</td>
            <td>
              {delivery.lastError ?? (delivery.responseStatus ? `${delivery.responseStatus}` : '')}
            </td>
            <td>
              {can(membership, 'integrations:manage') && delivery.status === 'failed' ? (
                <Button
                  size="sm"
                  loading={retry.isPending && retry.variables === delivery.id}
                  onClick={() => retry.mutate(delivery.id)}
                >
                  Send again
                </Button>
              ) : null}
            </td>
          </tr>
        ))}
      </Table>
    </>
  );
}

function Webhooks() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const manage = can(membership, 'integrations:manage');
  const [url, setUrl] = useState('');
  const [events, setEvents] = useState<WebhookEvent[]>(['lead.created']);
  const [secret, setSecret] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const endpoints = useQuery({
    queryKey: key('webhooks'),
    queryFn: ({ signal }) =>
      apiRequest(`${base}/webhooks`, { schema: webhookEndpointListSchema, signal }),
  });
  const create = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/webhooks`, {
        method: 'POST',
        body: { url, events },
        schema: createWebhookResponseSchema,
      }),
    onSuccess: async (data) => {
      setSecret(data.secret);
      setUrl('');
      await queryClient.invalidateQueries({ queryKey: key('webhooks') });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/webhooks/${id}`, { method: 'DELETE', schema: okResponseSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key('webhooks') }),
  });

  return (
    <Card title="Notifications to your own systems">
      <div className="qr-stack">
        <p className="qr-muted">
          QuoteRing sends a signed message to your address when something happens. The message holds
          ids, not customer details. Check the <code>quotering-signature</code> header with your
          secret.
        </p>
        {secret ? <OneTimeSecret title="Signing secret" value={secret} /> : null}
        {remove.isError ? <Alert tone="danger">{errorMessage(remove.error)}</Alert> : null}
        {endpoints.isPending ? (
          <LoadingState label="Loading addresses" />
        ) : endpoints.isError ? (
          <p className="qr-muted">Addresses could not be loaded.</p>
        ) : endpoints.data.items.length === 0 ? (
          <p className="qr-muted">No addresses yet.</p>
        ) : (
          <ul className="qr-stack">
            {endpoints.data.items.map((endpoint) => (
              <li key={endpoint.id}>
                <div className="qr-row">
                  <code>{endpoint.url}</code>
                  <span className="qr-muted">
                    {endpoint.events.map((event) => WEBHOOK_EVENT_LABELS[event]).join(', ')}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={open === endpoint.id}
                    onClick={() => setOpen(open === endpoint.id ? null : endpoint.id)}
                  >
                    {open === endpoint.id ? 'Hide notifications' : 'Show notifications'}
                  </Button>
                  {manage ? (
                    <ConfirmButton
                      label={`Remove ${endpoint.url}`}
                      question="Remove this address? Nothing more will be sent to it."
                      confirmLabel="Remove"
                      variant="danger"
                      loading={remove.isPending && remove.variables === endpoint.id}
                      onConfirm={() => remove.mutate(endpoint.id)}
                    >
                      Remove
                    </ConfirmButton>
                  ) : null}
                </div>
                {open === endpoint.id ? <Deliveries endpointId={endpoint.id} /> : null}
              </li>
            ))}
          </ul>
        )}
        {manage ? (
          <form
            className="qr-stack"
            onSubmit={(event) => {
              event.preventDefault();
              create.mutate();
            }}
          >
            {create.isError ? <Alert tone="danger">{errorMessage(create.error)}</Alert> : null}
            <TextField
              label="Address"
              type="url"
              placeholder="https://example.com/quotering"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              hint="Must start with https:// and be reachable from the internet."
              required
            />
            <fieldset className="qr-fieldset">
              <legend>Send when</legend>
              {WEBHOOK_EVENTS.map((event) => (
                <CheckboxField
                  key={event}
                  label={WEBHOOK_EVENT_LABELS[event]}
                  checked={events.includes(event)}
                  onChange={(change) =>
                    setEvents(
                      change.target.checked
                        ? [...events, event]
                        : events.filter((item) => item !== event),
                    )
                  }
                />
              ))}
            </fieldset>
            <div>
              <Button type="submit" loading={create.isPending}>
                Add address
              </Button>
            </div>
          </form>
        ) : null}
      </div>
    </Card>
  );
}

function ApiKeys() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const manage = can(membership, 'integrations:manage');
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<ApiKeyScope[]>(['leads:read']);
  const [secret, setSecret] = useState<string | null>(null);
  const keys = useQuery({
    queryKey: key('api-keys'),
    queryFn: ({ signal }) => apiRequest(`${base}/api-keys`, { schema: apiKeyListSchema, signal }),
  });
  const create = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/api-keys`, {
        method: 'POST',
        body: { name, scopes },
        schema: createApiKeyResponseSchema,
      }),
    onSuccess: async (data) => {
      setSecret(data.secret);
      setName('');
      await queryClient.invalidateQueries({ queryKey: key('api-keys') });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/api-keys/${id}`, { method: 'DELETE', schema: okResponseSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key('api-keys') }),
  });

  return (
    <Card title="API keys">
      <div className="qr-stack">
        <p className="qr-muted">
          Your own systems can read and add leads at <code>/api/v1/ext/leads</code>, with a key in
          the <code>Authorization: Bearer</code> header. Keep keys on a server, never in a web page.
        </p>
        {secret ? <OneTimeSecret title="New key" value={secret} /> : null}
        {revoke.isError ? <Alert tone="danger">{errorMessage(revoke.error)}</Alert> : null}
        {keys.isPending ? (
          <LoadingState label="Loading keys" />
        ) : keys.isError ? (
          <p className="qr-muted">Keys could not be loaded.</p>
        ) : keys.data.items.length === 0 ? (
          <p className="qr-muted">No keys yet.</p>
        ) : (
          <Table caption="Keys" columns={['Name', 'Starts with', 'May', 'Last used', '']}>
            {keys.data.items.map((apiKey) => (
              <tr key={apiKey.id}>
                <td>{apiKey.name}</td>
                <td>
                  <code>{apiKey.prefix}</code>
                </td>
                <td>{apiKey.scopes.map((scope) => API_KEY_SCOPE_LABELS[scope]).join(', ')}</td>
                <td>{apiKey.lastUsedAt ? formatDateTime(apiKey.lastUsedAt) : 'Never'}</td>
                <td>
                  {apiKey.revokedAt ? (
                    <Badge>Revoked</Badge>
                  ) : manage ? (
                    <ConfirmButton
                      label={`Revoke ${apiKey.name}`}
                      question={`Revoke ${apiKey.name}? Systems using it stop working at once.`}
                      confirmLabel="Revoke"
                      variant="danger"
                      loading={revoke.isPending && revoke.variables === apiKey.id}
                      onConfirm={() => revoke.mutate(apiKey.id)}
                    >
                      Revoke
                    </ConfirmButton>
                  ) : null}
                </td>
              </tr>
            ))}
          </Table>
        )}
        {manage ? (
          <form
            className="qr-stack"
            onSubmit={(event) => {
              event.preventDefault();
              create.mutate();
            }}
          >
            {create.isError ? <Alert tone="danger">{errorMessage(create.error)}</Alert> : null}
            <TextField
              label="Key name"
              value={name}
              maxLength={60}
              onChange={(event) => setName(event.target.value)}
              hint="For example the system that will use it."
              required
            />
            <fieldset className="qr-fieldset">
              <legend>The key may</legend>
              {API_KEY_SCOPES.map((scope) => (
                <CheckboxField
                  key={scope}
                  label={API_KEY_SCOPE_LABELS[scope]}
                  checked={scopes.includes(scope)}
                  onChange={(change) =>
                    setScopes(
                      change.target.checked
                        ? [...scopes, scope]
                        : scopes.filter((item) => item !== scope),
                    )
                  }
                />
              ))}
            </fieldset>
            <div>
              <Button type="submit" loading={create.isPending}>
                Make a key
              </Button>
            </div>
          </form>
        ) : null}
      </div>
    </Card>
  );
}

/** Customer systems, notifications to the business's own systems, and API keys. */
export function IntegrationsPage() {
  const { membership, base, key } = useTenantApi();
  const [search] = useSearchParams();
  const allowed = can(membership, 'integrations:read');
  const connections = useQuery({
    queryKey: key('integrations'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/integrations`, { schema: connectionsSchema, signal }),
  });
  if (!allowed) return <NoAccess />;
  const returned = RETURN_MESSAGES[search.get('jobber') ?? ''];

  return (
    <div className="qr-stack">
      <PageHeader
        title="Integrations"
        description="Send leads to the systems you already use. Credentials are never shown again once saved."
      />
      {returned ? <Alert tone={returned.tone}>{returned.text}</Alert> : null}
      {connections.isPending ? (
        <LoadingState label="Loading connections" />
      ) : connections.isError ? (
        <ErrorState
          title="Connections could not be loaded"
          action={<Button onClick={() => void connections.refetch()}>Try again</Button>}
        />
      ) : connections.data.items.length === 0 ? (
        <EmptyState title="No systems to connect" />
      ) : (
        connections.data.items.map((connection) => (
          <Connection key={connection.provider} connection={connection} />
        ))
      )}
      {hasFeature(membership, 'payments') ? <StripeCard /> : null}
      <Webhooks />
      <ApiKeys />
    </div>
  );
}
