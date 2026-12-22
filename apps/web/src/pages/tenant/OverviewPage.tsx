import { okResponseSchema, ROLE_LABELS } from '@quotering/shared';
import { Alert, Button, Card, PageHeader } from '@quotering/ui';
import { useMutation } from '@tanstack/react-query';
import { Link } from 'react-router';
import { apiRequest } from '../../lib/api';
import { can, useTenant } from '../../lib/session';
import { PublicLinksCard, TodayCards } from './TodayCards';

export function OverviewPage() {
  const { me, membership } = useTenant();
  const resend = useMutation({
    mutationFn: () =>
      apiRequest('/api/v1/auth/email/resend', { method: 'POST', schema: okResponseSchema }),
  });
  const base = `/t/${membership.tenantId}`;

  return (
    <div className="qr-stack">
      <PageHeader title={membership.tenantName} description={`Signed in as ${me.user.name}.`} />

      {!me.user.emailVerified ? (
        <Alert tone="warning" title="Confirm your email address">
          <p>We sent a confirmation link to {me.user.email}.</p>
          {resend.isSuccess ? (
            <p role="status">A new link is on its way.</p>
          ) : (
            <Button size="sm" loading={resend.isPending} onClick={() => resend.mutate()}>
              Send the link again
            </Button>
          )}
        </Alert>
      ) : null}

      <TodayCards />
      <PublicLinksCard />

      <Card title="Your access">
        <dl className="qr-details">
          <dt>Role</dt>
          <dd>{ROLE_LABELS[membership.role]}</dd>
          <dt>Email</dt>
          <dd>{me.user.email}</dd>
        </dl>
      </Card>

      {can(membership, 'members:manage') ? (
        <Card title="Next steps">
          <ul>
            <li>
              <Link className="qr-link" to={`${base}/team`}>
                Invite your team
              </Link>{' '}
              and give each person the right role.
            </li>
            <li>
              <Link className="qr-link" to={`${base}/settings`}>
                Check your business details
              </Link>
              .
            </li>
          </ul>
        </Card>
      ) : null}
    </div>
  );
}
