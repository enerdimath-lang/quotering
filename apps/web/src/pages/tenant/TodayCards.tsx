import {
  APPOINTMENT_STATUS_LABELS,
  appointmentListSchema,
  inboxCountsSchema,
  leadCountsSchema,
  quoteListSchema,
} from '@quotering/shared';
import { Badge, Button, Card, TextField } from '@quotering/ui';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { apiRequest } from '../../lib/api';
import { formatTime, STATUS_TONES, todayLocal } from '../../lib/schedule';
import { can } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const REFRESH_MS = 60_000;

/** What is waiting for this person, and today's visits. Each part appears only for roles it is for. */
export function TodayCards() {
  const { membership, base, key } = useTenantApi();
  const link = (path: string) => `/t/${membership.tenantId}/${path}`;
  const today = todayLocal();
  const seesLeads = can(membership, 'leads:read');
  const seesInbox = can(membership, 'conversations:read');
  const seesVisits = can(membership, 'appointments:read_assigned');
  const seesAllVisits = can(membership, 'appointments:read');
  const seesQuotes = can(membership, 'quotes:read');

  const leads = useQuery({
    queryKey: key('leads', 'counts'),
    enabled: seesLeads,
    refetchInterval: REFRESH_MS,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/leads/counts`, { schema: leadCountsSchema, signal }),
  });
  const inbox = useQuery({
    queryKey: key('conversations', 'counts'),
    enabled: seesInbox,
    refetchInterval: REFRESH_MS,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/conversations/counts`, { schema: inboxCountsSchema, signal }),
  });
  const visits = useQuery({
    queryKey: key('appointments', 'today', today),
    enabled: seesVisits,
    refetchInterval: REFRESH_MS,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/appointments?from=${today}&days=1`, {
        schema: appointmentListSchema,
        signal,
      }),
  });
  const waitingVisits = useQuery({
    queryKey: key('appointments', 'waiting', today),
    enabled: seesAllVisits,
    refetchInterval: REFRESH_MS,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/appointments?from=${today}&days=42&status=pending_approval`, {
        schema: appointmentListSchema,
        signal,
      }),
  });
  const waitingQuotes = useQuery({
    queryKey: key('quotes', 'waiting'),
    enabled: seesQuotes,
    refetchInterval: REFRESH_MS,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/quotes?status=pending_approval`, { schema: quoteListSchema, signal }),
  });

  if (!seesLeads && !seesVisits) return null;
  const failed = [leads, inbox, visits, waitingVisits, waitingQuotes].some((q) => q.isError);
  const quotesShown = waitingQuotes.data
    ? `${waitingQuotes.data.items.length}${waitingQuotes.data.nextCursor ? '+' : ''}`
    : null;
  const day = visits.data?.items.filter((visit) => visit.status !== 'cancelled') ?? [];

  return (
    <>
      {failed ? (
        <p className="qr-muted" role="status">
          Some of today&apos;s figures could not be loaded. They are tried again every minute.
        </p>
      ) : null}
      {seesLeads ? (
        <Card title="Waiting for you">
          <dl className="qr-details">
            {leads.data ? (
              <>
                <dt>New leads</dt>
                <dd>
                  <Link className="qr-link" to={link('leads?status=new')}>
                    {leads.data.byStatus.new}
                  </Link>
                </dd>
              </>
            ) : null}
            {inbox.data ? (
              <>
                <dt>Conversations that need a person</dt>
                <dd>
                  <Link className="qr-link" to={link('inbox?filter=needs_review')}>
                    {inbox.data.needsReview}
                  </Link>
                </dd>
                <dt>Conversations with new messages</dt>
                <dd>
                  <Link className="qr-link" to={link('inbox')}>
                    {inbox.data.unread}
                  </Link>
                </dd>
              </>
            ) : null}
            {quotesShown !== null ? (
              <>
                <dt>Quotes awaiting approval</dt>
                <dd>
                  <Link className="qr-link" to={link('quotes?status=pending_approval')}>
                    {quotesShown}
                  </Link>
                </dd>
              </>
            ) : null}
            {waitingVisits.data ? (
              <>
                <dt>Visits awaiting approval</dt>
                <dd>
                  {waitingVisits.data.items.length === 0 ? '0' : null}
                  {waitingVisits.data.items.map((visit) => (
                    <div key={visit.id}>
                      <Link className="qr-link" to={link(`calendar/${visit.id}`)}>
                        {visit.contactName}
                      </Link>
                    </div>
                  ))}
                </dd>
              </>
            ) : null}
          </dl>
        </Card>
      ) : null}
      {seesVisits && visits.data ? (
        <Card title={seesAllVisits ? "Today's visits" : 'Your visits today'}>
          {day.length === 0 ? (
            <p className="qr-muted">No visits today.</p>
          ) : (
            <ul className="qr-checklist">
              {day.map((visit) => (
                <li key={visit.id}>
                  <div>
                    <Link className="qr-link" to={link(`calendar/${visit.id}`)}>
                      {formatTime(visit.startsAt, visit.timeZone)} {visit.contactName}
                    </Link>
                    <div className="qr-muted">
                      {visit.serviceName ?? 'Visit'}
                      {seesAllVisits ? `, ${visit.technicianName ?? 'nobody chosen yet'}` : ''}
                    </div>
                  </div>
                  <Badge tone={STATUS_TONES[visit.status]}>
                    {APPOINTMENT_STATUS_LABELS[visit.status]}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : null}
    </>
  );
}

function CopyLink({ label, url, hint }: { label: string; url: string; hint: string }) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied('yes');
    } catch {
      setCopied('failed');
    }
  };
  return (
    <div>
      <TextField
        label={label}
        value={url}
        readOnly
        hint={hint}
        onFocus={(event) => event.target.select()}
      />
      <div className="qr-row">
        <Button size="sm" aria-label={`Copy: ${label}`} onClick={() => void copy()}>
          Copy
        </Button>
        <a className="qr-link" href={url} target="_blank" rel="noreferrer">
          Open
        </a>
        <span role="status" className="qr-muted">
          {copied === 'yes'
            ? 'Copied.'
            : copied === 'failed'
              ? 'Select the address to copy it.'
              : ''}
        </span>
      </div>
    </div>
  );
}

/** The addresses a business puts on its website, in its email footer or on social media. */
export function PublicLinksCard() {
  const { membership } = useTenantApi();
  if (!can(membership, 'settings:read')) return null;
  const at = (kind: 'r' | 'c') => `${window.location.origin}/${kind}/${membership.tenantSlug}`;
  return (
    <Card title="Links for your customers">
      <div className="qr-stack">
        <CopyLink
          label="Request form"
          url={at('r')}
          hint="Customers describe the job here and it arrives as a lead."
        />
        <CopyLink
          label="Website chat"
          url={at('c')}
          hint="Customers write here and it arrives in the inbox."
        />
      </div>
    </Card>
  );
}
