import {
  AUDIENCE_EXCLUSION_LABELS,
  AUDIENCE_EXCLUSIONS,
  audiencePreviewSchema,
  CAMPAIGN_KIND_LABELS,
  CAMPAIGN_KINDS,
  CAMPAIGN_OPT_OUT,
  campaignListSchema,
  campaignResultsSchema,
  campaignSchema,
  serviceListSchema,
  type CampaignAudience,
  type CampaignKind,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmButton,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  Table,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { formatDate, formatDateTime } from '../../lib/format';
import { formatMoney, parseAmount } from '../../lib/money';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

/** Campaigns sent and drafted, newest first. */
export function CampaignsPage() {
  const { membership, base, key } = useTenantApi();
  const allowed = can(membership, 'reports:read');
  const campaigns = useQuery({
    queryKey: key('campaigns'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/campaigns`, { schema: campaignListSchema, signal }),
  });
  if (!allowed) return <NoAccess />;
  const tenant = `/t/${membership.tenantId}`;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Campaigns"
        description="Texts to past customers who agreed to hear from you."
        actions={
          can(membership, 'campaigns:manage') ? (
            <Link className="qr-link" to={`${tenant}/campaigns/new`}>
              New campaign
            </Link>
          ) : null
        }
      />
      {campaigns.isPending ? (
        <LoadingState label="Loading campaigns" />
      ) : campaigns.isError ? (
        <ErrorState
          title="Campaigns could not be loaded"
          action={<Button onClick={() => void campaigns.refetch()}>Try again</Button>}
        />
      ) : campaigns.data.items.length === 0 ? (
        <EmptyState
          title="No campaigns yet"
          description="A campaign reaches customers who agreed to marketing and have not opted out."
        />
      ) : (
        <Table caption="Campaigns" columns={['Name', 'Audience', 'Status', 'Sent']}>
          {campaigns.data.items.map((campaign) => (
            <tr key={campaign.id}>
              <td>
                <Link className="qr-link" to={`${tenant}/campaigns/${campaign.id}`}>
                  {campaign.name}
                </Link>
              </td>
              <td>{CAMPAIGN_KIND_LABELS[campaign.kind]}</td>
              <td>
                <Badge tone={campaign.status === 'sent' ? 'success' : 'neutral'}>
                  {campaign.status === 'sent' ? 'Sent' : 'Draft'}
                </Badge>
              </td>
              <td>{campaign.sentAt ? formatDateTime(campaign.sentAt) : ''}</td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}

/** The audience a person chose, as the API wants it. */
export function audienceOf(
  kind: CampaignKind,
  values: { months: string; serviceId: string; days: string },
): CampaignAudience {
  if (kind === 'reactivation') return { kind, monthsSinceVisit: Number(values.months) };
  if (kind === 'seasonal') return { kind, serviceId: values.serviceId || null };
  return { kind, daysSinceSent: Number(values.days) };
}

/** Writes a campaign, shows who it would reach, and saves it as a draft. */
export function NewCampaignPage() {
  const { membership, base, key } = useTenantApi();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'campaigns:manage');
  const [name, setName] = useState('');
  const [kind, setKind] = useState<CampaignKind>('reactivation');
  const [values, setValues] = useState({ months: '12', serviceId: '', days: '14' });
  const [message, setMessage] = useState('');
  const [cost, setCost] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const serviceList = useQuery({
    queryKey: key('services'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(`${base}/services`, { schema: serviceListSchema, signal }),
  });
  const audience = audienceOf(kind, values);
  const preview = useQuery({
    queryKey: key('campaigns', 'preview', JSON.stringify(audience)),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/campaigns/preview`, {
        method: 'POST',
        body: { audience },
        schema: audiencePreviewSchema,
        signal,
      }),
  });
  const create = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/campaigns`, { method: 'POST', body, schema: campaignSchema }),
    onSuccess: async (campaign) => {
      await queryClient.invalidateQueries({ queryKey: key('campaigns') });
      await navigate(`/t/${membership.tenantId}/campaigns/${campaign.id}`);
    },
  });
  if (!allowed) return <NoAccess />;

  const submit = () => {
    const costCents = cost.trim() === '' ? null : parseAmount(cost);
    if (cost.trim() !== '' && costCents === null) {
      setProblem('Write the cost as an amount, for example 120 or 120.50.');
      return;
    }
    setProblem(null);
    create.mutate({ name, audience, message, costCents });
  };

  return (
    <div className="qr-stack">
      <PageHeader
        title="New campaign"
        description="Saved as a draft. Nothing is sent until you send it."
      />
      <Card title="Campaign">
        <form
          className="qr-stack"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {problem ? <Alert tone="danger">{problem}</Alert> : null}
          {create.isError ? <Alert tone="danger">{errorMessage(create.error)}</Alert> : null}
          <TextField
            label="Name"
            value={name}
            maxLength={80}
            onChange={(e) => setName(e.target.value)}
            required
          />
          <SelectField
            label="Who"
            value={kind}
            onChange={(e) => setKind(e.target.value as CampaignKind)}
            options={CAMPAIGN_KINDS.map((value) => ({ value, label: CAMPAIGN_KIND_LABELS[value] }))}
          />
          {kind === 'reactivation' ? (
            <TextField
              label="Months since their last visit"
              type="number"
              min={3}
              max={36}
              value={values.months}
              onChange={(e) => setValues({ ...values, months: e.target.value })}
            />
          ) : kind === 'seasonal' ? (
            <SelectField
              label="Service"
              value={values.serviceId}
              onChange={(e) => setValues({ ...values, serviceId: e.target.value })}
              options={[
                { value: '', label: 'Any service' },
                ...(serviceList.data?.items ?? []).map((service) => ({
                  value: service.id,
                  label: service.name,
                })),
              ]}
            />
          ) : (
            <TextField
              label="Days since the quote was sent"
              type="number"
              min={3}
              max={180}
              value={values.days}
              onChange={(e) => setValues({ ...values, days: e.target.value })}
            />
          )}
          <TextAreaField
            label="Message"
            value={message}
            maxLength={300}
            onChange={(e) => setMessage(e.target.value)}
            hint={`"${CAMPAIGN_OPT_OUT}" is added at the end.`}
            required
          />
          <TextField
            label="What it cost (optional)"
            inputMode="decimal"
            value={cost}
            onChange={(e) => setCost(e.target.value)}
            hint="Used for cost per booked job. Leave empty if there was no cost."
          />
          <section aria-label="Who it would reach" className="qr-stack">
            {preview.isPending ? (
              <LoadingState label="Counting customers" />
            ) : preview.isError ? (
              <p className="qr-muted">The audience could not be counted.</p>
            ) : (
              <>
                <p>
                  <strong>{preview.data.eligible}</strong> of {preview.data.matching} matching
                  customers can be sent this campaign.
                </p>
                <ul>
                  {AUDIENCE_EXCLUSIONS.filter((reason) => preview.data.excluded[reason] > 0).map(
                    (reason) => (
                      <li key={reason}>
                        {AUDIENCE_EXCLUSION_LABELS[reason]}: {preview.data.excluded[reason]}
                      </li>
                    ),
                  )}
                </ul>
              </>
            )}
          </section>
          <div>
            <Button type="submit" variant="primary" loading={create.isPending}>
              Save as a draft
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}

/** A campaign's message, and what it led to once sent. */
export function CampaignPage() {
  const { membership, base, key } = useTenantApi();
  const { campaignId = '' } = useParams();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'reports:read');
  const results = useQuery({
    queryKey: key('campaigns', campaignId),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/campaigns/${campaignId}`, { schema: campaignResultsSchema, signal }),
  });
  const send = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/campaigns/${campaignId}/send`, {
        method: 'POST',
        schema: campaignResultsSchema,
      }),
    onSuccess: (data) => queryClient.setQueryData(key('campaigns', campaignId), data),
  });
  if (!allowed) return <NoAccess />;
  if (results.isPending) return <LoadingState label="Loading the campaign" />;
  if (results.isError) return <ErrorState title="The campaign could not be loaded" />;
  const { campaign } = results.data;
  const data = results.data;

  return (
    <div className="qr-stack">
      <PageHeader
        title={campaign.name}
        description={`${CAMPAIGN_KIND_LABELS[campaign.kind]}. Created ${formatDate(campaign.createdAt)}.`}
      />
      <Card title="Message">
        <p>
          {campaign.message} {CAMPAIGN_OPT_OUT}
        </p>
      </Card>
      {campaign.status === 'draft' ? (
        can(membership, 'campaigns:manage') ? (
          <div className="qr-stack">
            {send.isError ? <Alert tone="danger">{errorMessage(send.error)}</Alert> : null}
            <ConfirmButton
              question="Send this campaign now? It cannot be taken back."
              confirmLabel="Send"
              loading={send.isPending}
              onConfirm={() => send.mutate()}
            >
              Send campaign
            </ConfirmButton>
          </div>
        ) : (
          <p className="qr-muted">Not sent yet.</p>
        )
      ) : (
        <Card title="Results">
          <div className="qr-stack">
            <p className="qr-muted">
              Counted by timing: replies within 14 days, visits booked within 30 days and payments
              within 60 days of sending. That does not prove the campaign caused them.
            </p>
            <dl className="qr-facts">
              <dt>Sent</dt>
              <dd>{data.sent}</dd>
              <dt>Wrote back</dt>
              <dd>{data.replied}</dd>
              <dt>Booked a visit</dt>
              <dd>{data.booked}</dd>
              <dt>Paid</dt>
              <dd>
                {data.paidCents === null
                  ? 'Not known: payments are not connected'
                  : formatMoney(data.paidCents, null)}
              </dd>
              <dt>Cost per booked job</dt>
              <dd>
                {data.costPerBookedCents === null
                  ? campaign.costCents === null
                    ? 'No cost entered'
                    : 'Nothing booked yet'
                  : formatMoney(data.costPerBookedCents, null)}
              </dd>
            </dl>
            {Object.keys(data.blocked).length > 0 ? (
              <Table caption="Not sent" columns={['Reason', 'Customers']}>
                {Object.entries(data.blocked).map(([reason, count]) => (
                  <tr key={reason}>
                    <td>{reason.replace(/_/g, ' ')}</td>
                    <td>{count}</td>
                  </tr>
                ))}
              </Table>
            ) : null}
          </div>
        </Card>
      )}
    </div>
  );
}
