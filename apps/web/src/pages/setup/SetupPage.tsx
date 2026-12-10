import { onboardingSchema, type ChecklistItemKey } from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmButton,
  ErrorState,
  LoadingState,
  PageHeader,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const ITEMS: Record<ChecklistItemKey, { label: string; detail: string; to: string }> = {
  profile: {
    label: 'Business details',
    detail: 'Phone number, trade, country, time zone and currency.',
    to: 'settings',
  },
  location: { label: 'A location', detail: 'Where the business operates from.', to: 'settings' },
  services: {
    label: 'Services',
    detail: 'At least one service you offer.',
    to: 'services',
  },
  hours: { label: 'Opening hours', detail: 'When the business is open.', to: 'hours' },
  service_area: {
    label: 'Service area',
    detail: 'The postal codes or cities you cover.',
    to: 'service-area',
  },
  pricing: { label: 'Prices', detail: 'At least one price in the pricebook.', to: 'pricing' },
  emergency: {
    label: 'Emergency contacts',
    detail: 'Who to reach when a customer reports an emergency.',
    to: 'alerts',
  },
  ai: {
    label: 'Assistant settings',
    detail: 'How the assistant introduces itself and what it may offer.',
    to: 'assistant',
  },
};

export function SetupPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'settings:read');
  const onboarding = useQuery({
    queryKey: key('onboarding'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(`${base}/onboarding`, { schema: onboardingSchema, signal }),
  });
  const setMode = useMutation({
    mutationFn: (mode: 'test' | 'live') =>
      apiRequest(`${base}/mode`, { method: 'POST', body: { mode }, schema: onboardingSchema }),
    onSuccess: (data) => queryClient.setQueryData(key('onboarding'), data),
  });

  if (!allowed) return <NoAccess />;
  const link = (to: string) => `/t/${membership.tenantId}/${to}`;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Getting started"
        description="Finish these steps, then switch the business from test mode to live."
      />
      {onboarding.isPending ? (
        <LoadingState label="Loading setup" />
      ) : onboarding.isError ? (
        <ErrorState
          title="Setup could not be loaded"
          action={<Button onClick={() => void onboarding.refetch()}>Try again</Button>}
        />
      ) : (
        <>
          <Card
            title="Mode"
            actions={
              onboarding.data.mode === 'live' ? (
                <Badge tone="success">Live</Badge>
              ) : (
                <Badge tone="info">Test mode</Badge>
              )
            }
          >
            <div className="qr-stack">
              {setMode.isError ? <Alert tone="danger">{errorMessage(setMode.error)}</Alert> : null}
              {onboarding.data.mode === 'live' ? (
                <p>
                  The business is live
                  {onboarding.data.activatedAt
                    ? ` since ${formatDateTime(onboarding.data.activatedAt)}`
                    : ''}
                  .
                </p>
              ) : (
                <p>
                  In test mode nothing is sent to real customers. You can try everything safely
                  before going live.
                </p>
              )}
              {can(membership, 'tenant:update') ? (
                <div>
                  {onboarding.data.mode === 'live' ? (
                    <ConfirmButton
                      question="Return to test mode? Customers will stop receiving messages."
                      confirmLabel="Return to test mode"
                      loading={setMode.isPending}
                      onConfirm={() => setMode.mutate('test')}
                    >
                      Return to test mode
                    </ConfirmButton>
                  ) : onboarding.data.readyToActivate ? (
                    <ConfirmButton
                      question="Go live? QuoteRing will start responding to real customers."
                      confirmLabel="Go live"
                      variant="primary"
                      loading={setMode.isPending}
                      onConfirm={() => setMode.mutate('live')}
                    >
                      Go live
                    </ConfirmButton>
                  ) : (
                    <p className="qr-muted">Finish the required steps below to go live.</p>
                  )}
                </div>
              ) : null}
            </div>
          </Card>

          <Card title="Setup checklist">
            <ul className="qr-checklist">
              {onboarding.data.items.map((item) => (
                <li key={item.key}>
                  <div>
                    <Link className="qr-link" to={link(ITEMS[item.key].to)}>
                      {ITEMS[item.key].label}
                    </Link>
                    <div className="qr-muted">{ITEMS[item.key].detail}</div>
                  </div>
                  <span className="qr-row">
                    {item.required ? null : <Badge>Optional</Badge>}
                    {item.done ? (
                      <Badge tone="success">Done</Badge>
                    ) : (
                      <Badge tone="warning">To do</Badge>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
    </div>
  );
}
