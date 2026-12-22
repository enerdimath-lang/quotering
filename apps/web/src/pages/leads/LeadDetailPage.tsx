import {
  CONSENT_METHOD_LABELS,
  CONSENT_METHODS,
  DUPLICATE_REASON_LABELS,
  duplicateListSchema,
  LEAD_SOURCE_LABELS,
  LEAD_STATUS_LABELS,
  LEAD_STATUSES,
  leadDetailSchema,
  leadSchema,
  memberListSchema,
  okResponseSchema,
  roleHasPermission,
  timelineEventSchema,
  type Duplicate,
  type LeadStatus,
  type TimelineEvent,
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
import { useRef, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError, apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { PhoneLink } from '../../lib/contact';
import { formatDateTime } from '../../lib/format';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';
import { DeleteCustomerData } from './DeleteCustomerData';
import { EvidenceSection } from './EvidenceSection';
import { StatusBadge } from './LeadsPage';
import { RelatedCard } from './RelatedCard';

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** One line of plain text for a timeline entry. Customer text is shown as text, never as markup. */
export function describeEvent(event: TimelineEvent): string {
  const { data } = event;
  switch (event.type) {
    case 'lead_created': {
      const source = text(data.source);
      const label = source in LEAD_SOURCE_LABELS ? LEAD_SOURCE_LABELS[source as never] : 'Request';
      return `Request received: ${label}`;
    }
    case 'status_changed': {
      const to = text(data.to);
      const label = to in LEAD_STATUS_LABELS ? LEAD_STATUS_LABELS[to as LeadStatus] : to;
      const reason = text(data.lostReason);
      return reason ? `Status changed to ${label}: ${reason}` : `Status changed to ${label}`;
    }
    case 'assigned':
      return text(data.to) ? `Assigned to ${text(data.to)}` : 'Assignment removed';
    case 'note_added':
      return text(data.text);
    case 'contacts_merged':
      return `Merged with ${text(data.mergedName) || 'another customer'}`;
    case 'call_missed':
      return data.afterHours === true ? 'Missed call, outside opening hours' : 'Missed call';
    case 'call_answered':
      return 'Call answered';
    case 'message_sent':
      return `Message sent: ${text(data.body)}`;
    case 'message_received':
      return `Message received: ${text(data.body)}`;
    case 'opted_out':
      return 'Asked not to receive messages';
    case 'opted_in':
      return 'Agreed to receive messages again';
    case 'lead_qualified':
      return 'The assistant collected everything needed';
    case 'handed_to_person':
      return 'The assistant handed the conversation to a person';
    case 'person_took_over':
      return 'A person took over the conversation';
    case 'appointment_booked':
      return data.pending === true
        ? 'Appointment requested, waiting for approval'
        : 'Appointment booked';
    case 'appointment_changed':
      return 'Appointment moved';
    case 'appointment_cancelled':
      return 'Appointment cancelled';
    case 'appointment_completed':
      return 'Visit completed';
    case 'appointment_no_show':
      return 'Customer was not there for the visit';
    case 'evidence_requested':
      return 'Photos requested from the customer';
    case 'evidence_added':
      return data.source === 'customer_link'
        ? 'Customer sent a photo or video'
        : 'Photo or video added';
    case 'quote_sent':
      return `Quote ${text(data.number)} sent`.replace('  ', ' ');
    case 'quote_accepted':
      return 'Customer accepted the quote';
    case 'quote_rejected':
      return 'Customer declined the quote';
    case 'consent_recorded':
      return data.granted === true
        ? 'Customer agreed to be contacted'
        : 'Customer asked not to be messaged';
    case 'payment_received':
      if (data.duplicate === true) {
        return `Quote ${text(data.number)} was paid a second time. Give one payment back in Stripe.`;
      }
      return text(data.number)
        ? `Stripe confirmed payment of quote ${text(data.number)}`
        : 'Stripe confirmed a payment';
  }
}

export function LeadDetailPage() {
  const { leadId = '' } = useParams();
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'leads:read');
  const canWrite = can(membership, 'leads:write');
  const canAssign = can(membership, 'leads:assign');
  const noteForm = useRef<HTMLFormElement>(null);
  const [status, setStatus] = useState<LeadStatus | null>(null);

  const detail = useQuery({
    queryKey: key('leads', 'detail', leadId),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/leads/${leadId}`, { schema: leadDetailSchema, signal }),
  });
  const members = useQuery({
    queryKey: key('members'),
    enabled: allowed && canAssign && can(membership, 'members:read'),
    queryFn: ({ signal }) => apiRequest(`${base}/members`, { schema: memberListSchema, signal }),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key('leads') });

  const saveStatus = useMutation({
    mutationFn: (body: { status: LeadStatus; lostReason: string }) =>
      apiRequest(`${base}/leads/${leadId}`, { method: 'PATCH', body, schema: leadSchema }),
    onSuccess: () => {
      setStatus(null);
      return refresh();
    },
  });
  const assign = useMutation({
    mutationFn: (membershipId: string | null) =>
      apiRequest(`${base}/leads/${leadId}/assignee`, {
        method: 'PUT',
        body: { membershipId },
        schema: leadSchema,
      }),
    onSuccess: refresh,
  });
  const saveConsent = useMutation({
    mutationFn: (body: { granted: boolean; method: string }) =>
      apiRequest(`${base}/leads/${leadId}/consent`, {
        method: 'POST',
        body,
        schema: leadDetailSchema,
      }),
    onSuccess: refresh,
  });
  const addNote = useMutation({
    mutationFn: (note: string) =>
      apiRequest(`${base}/leads/${leadId}/notes`, {
        method: 'POST',
        body: { text: note },
        schema: timelineEventSchema,
      }),
    onSuccess: () => {
      noteForm.current?.reset();
      return refresh();
    },
  });

  if (!allowed) return <NoAccess />;
  if (detail.isPending) return <LoadingState label="Loading lead" />;
  if (detail.isError) {
    const missing = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <ErrorState
        title={missing ? 'Lead not found' : 'The lead could not be loaded'}
        action={
          missing ? undefined : <Button onClick={() => void detail.refetch()}>Try again</Button>
        }
      />
    );
  }

  const { lead, contact, timeline, otherLeads, duplicates } = detail.data;
  const chosenStatus = status ?? lead.status;
  const link = (path: string) => `/t/${membership.tenantId}/${path}`;
  const assignable = (members.data?.items ?? []).filter(
    (member) => member.status === 'active' && roleHasPermission(member.role, 'leads:write'),
  );
  const campaign = [lead.utm.source, lead.utm.medium, lead.utm.campaign]
    .filter(Boolean)
    .join(' / ');

  const submitStatus = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    saveStatus.mutate({
      status: chosenStatus,
      lostReason: chosenStatus === 'lost' ? (values.lostReason ?? '') : '',
    });
  };
  const submitNote = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const note = (formValues(event.currentTarget).text ?? '').trim();
    if (note) addNote.mutate(note);
  };

  return (
    <div className="qr-stack">
      <PageHeader
        title={contact.name}
        description={`${LEAD_SOURCE_LABELS[lead.source]}, received ${formatDateTime(lead.createdAt)}.`}
        actions={
          <span className="qr-row">
            {lead.isTest ? <Badge>Test</Badge> : null}
            <StatusBadge status={lead.status} />
          </span>
        }
      />
      <p>
        <Link className="qr-link" to={link('leads')}>
          Back to all leads
        </Link>
      </p>

      {duplicates.length > 0 ? (
        <Alert tone="warning" title="This may be the same person as another customer">
          <p>
            {DUPLICATE_REASON_LABELS[duplicates[0]?.reason ?? 'same_name_and_postal_code']}.{' '}
            {can(membership, 'contacts:read') ? (
              <Link className="qr-link" to={link('duplicates')}>
                Review duplicates
              </Link>
            ) : null}
          </p>
        </Alert>
      ) : null}

      <Card title="Request">
        <dl className="qr-details">
          <dt>Service</dt>
          <dd>{lead.serviceName ?? 'Not chosen'}</dd>
          <dt>Message</dt>
          <dd style={{ whiteSpace: 'pre-wrap' }}>{lead.message ?? 'None'}</dd>
          <dt>Postal code</dt>
          <dd>
            {lead.postalCode ?? 'Not given'}{' '}
            {lead.inServiceArea === true ? <Badge tone="success">In service area</Badge> : null}
            {lead.inServiceArea === false ? (
              <Badge tone="warning">Outside service area</Badge>
            ) : null}
          </dd>
          {lead.referredBy ? (
            <>
              <dt>Referred by</dt>
              <dd>{lead.referredBy}</dd>
            </>
          ) : null}
          {campaign ? (
            <>
              <dt>Campaign</dt>
              <dd>{campaign}</dd>
            </>
          ) : null}
          {lead.lostReason ? (
            <>
              <dt>Reason lost</dt>
              <dd>{lead.lostReason}</dd>
            </>
          ) : null}
        </dl>
      </Card>

      <Card title="Customer">
        <dl className="qr-details">
          <dt>Phone</dt>
          <dd>
            {contact.phones.length === 0 ? 'Not given' : null}
            {contact.phones.map((phone) => (
              <div key={phone}>
                <PhoneLink phone={phone} />
              </div>
            ))}
          </dd>
          <dt>Email</dt>
          <dd>{contact.emails.length > 0 ? contact.emails.join(', ') : 'Not given'}</dd>
          <dt>Agreed to be contacted</dt>
          <dd>
            {contact.consents.some((c) => c.purpose === 'contact' && c.granted)
              ? 'Yes'
              : 'Not recorded'}
          </dd>
          <dt>Agreed to offers and news</dt>
          <dd>
            {contact.consents.some((c) => c.purpose === 'marketing' && c.granted) ? 'Yes' : 'No'}
          </dd>
        </dl>
        {can(membership, 'contacts:write') ? (
          <form
            className="qr-form"
            aria-label="Record the customer's answer"
            onSubmit={(event) => {
              event.preventDefault();
              const values = formValues(event.currentTarget);
              saveConsent.mutate({ granted: values.answer === 'yes', method: values.method ?? '' });
            }}
          >
            {saveConsent.isError ? (
              <Alert tone="danger">{errorMessage(saveConsent.error)}</Alert>
            ) : null}
            <p className="qr-muted">
              Quotes, reminders and payment links are texted only to customers who agreed. Record
              what the customer told you.
            </p>
            <div className="qr-grid-2">
              <SelectField
                label="May we contact you about this request?"
                name="answer"
                options={[
                  { value: 'yes', label: 'Yes, they agreed' },
                  { value: 'no', label: 'No, they do not want messages' },
                ]}
              />
              <SelectField
                label="How they told you"
                name="method"
                options={CONSENT_METHODS.map((value) => ({
                  value,
                  label: CONSENT_METHOD_LABELS[value],
                }))}
              />
            </div>
            <div>
              <Button type="submit" loading={saveConsent.isPending}>
                Save answer
              </Button>
            </div>
          </form>
        ) : null}
        {can(membership, 'contacts:delete') ? <DeleteCustomerData contactId={contact.id} /> : null}
      </Card>

      <RelatedCard leadId={lead.id} hasPhone={contact.phones.length > 0} />

      {can(membership, 'appointments:write') && lead.status !== 'lost' ? (
        <p>
          <Link
            className="qr-link"
            to={`/t/${membership.tenantId}/calendar/book?leadId=${lead.id}`}
          >
            Book a visit
          </Link>
        </p>
      ) : null}

      {can(membership, 'quotes:write') && lead.status !== 'lost' ? (
        <p>
          <Link className="qr-link" to={`/t/${membership.tenantId}/quotes/new?leadId=${lead.id}`}>
            Write a quote
          </Link>
        </p>
      ) : null}

      <EvidenceSection leadId={lead.id} />

      {canWrite || canAssign ? (
        <Card title="Work on this lead">
          <div className="qr-stack">
            {canWrite ? (
              <form className="qr-form" onSubmit={submitStatus} noValidate>
                {saveStatus.isError ? (
                  <Alert tone="danger">{errorMessage(saveStatus.error)}</Alert>
                ) : null}
                <div className="qr-grid-2">
                  <SelectField
                    label="Status"
                    value={chosenStatus}
                    onChange={(event) => setStatus(event.target.value as LeadStatus)}
                    options={LEAD_STATUSES.map((value) => ({
                      value,
                      label: LEAD_STATUS_LABELS[value],
                    }))}
                  />
                  {chosenStatus === 'lost' ? (
                    <TextField
                      label="Reason lost"
                      name="lostReason"
                      defaultValue={lead.lostReason ?? ''}
                      hint="Optional. Helps you see why work is lost."
                      error={fieldErrors(saveStatus.error).lostReason}
                    />
                  ) : null}
                </div>
                <div>
                  <Button type="submit" loading={saveStatus.isPending}>
                    Save status
                  </Button>
                </div>
              </form>
            ) : null}

            {canAssign ? (
              <div className="qr-form">
                {assign.isError ? <Alert tone="danger">{errorMessage(assign.error)}</Alert> : null}
                <SelectField
                  label="Assigned to"
                  value={lead.assignedMembershipId ?? ''}
                  disabled={assign.isPending}
                  onChange={(event) => assign.mutate(event.target.value || null)}
                  options={[
                    { value: '', label: 'Nobody yet' },
                    ...assignable.map((member) => ({ value: member.id, label: member.name })),
                    // Keep the current assignee visible even if the team list did not load.
                    ...(lead.assignedMembershipId &&
                    !assignable.some((member) => member.id === lead.assignedMembershipId)
                      ? [
                          {
                            value: lead.assignedMembershipId,
                            label: lead.assignedName ?? 'Assigned',
                          },
                        ]
                      : []),
                  ]}
                />
              </div>
            ) : null}
          </div>
        </Card>
      ) : null}

      <Card title="History">
        <div className="qr-stack">
          {canWrite ? (
            <form ref={noteForm} className="qr-form" onSubmit={submitNote} noValidate>
              {addNote.isError ? <Alert tone="danger">{errorMessage(addNote.error)}</Alert> : null}
              <TextAreaField label="Add a note" name="text" rows={2} maxLength={2000} />
              <div>
                <Button type="submit" loading={addNote.isPending}>
                  Add note
                </Button>
              </div>
            </form>
          ) : null}
          {timeline.length === 0 ? (
            <EmptyState title="Nothing yet" />
          ) : (
            <ol className="qr-checklist" aria-label="History, newest first">
              {timeline.map((event) => (
                <li key={event.id}>
                  <div>
                    <div style={{ whiteSpace: 'pre-wrap' }}>{describeEvent(event)}</div>
                    <div className="qr-muted">
                      {formatDateTime(event.createdAt)}
                      {event.actorName ? `, ${event.actorName}` : ''}
                      {event.leadId && event.leadId !== lead.id ? ', on another request' : ''}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      </Card>

      {otherLeads.length > 0 ? (
        <Card title="Other requests from this customer">
          <Table caption="Other requests" columns={['Received', 'Service', 'Status']}>
            {otherLeads.map((other) => (
              <tr key={other.id}>
                <td>
                  <Link className="qr-link" to={link(`leads/${other.id}`)}>
                    {formatDateTime(other.createdAt)}
                  </Link>
                </td>
                <td>{other.serviceName ?? ''}</td>
                <td>
                  <StatusBadge status={other.status} />
                </td>
              </tr>
            ))}
          </Table>
        </Card>
      ) : null}
    </div>
  );
}

function ContactSummary({ person }: { person: Duplicate['contacts'][number] }) {
  return (
    <div>
      <strong>{person.name}</strong>
      <div className="qr-muted">
        {[...person.phones, ...person.emails].join(', ') || 'No contact details'}
      </div>
      <div className="qr-muted">
        {person.leadCount === 1 ? '1 request' : `${person.leadCount} requests`}, first seen{' '}
        {formatDateTime(person.createdAt)}
      </div>
    </div>
  );
}

export function DuplicatesPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'contacts:read');
  const canResolve = can(membership, 'contacts:write');

  const duplicates = useQuery({
    queryKey: key('duplicates'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/duplicates`, { schema: duplicateListSchema, signal }),
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: key('leads') });
    return queryClient.invalidateQueries({ queryKey: key('duplicates') });
  };
  const merge = useMutation({
    mutationFn: (input: { id: string; keepContactId: string }) =>
      apiRequest(`${base}/duplicates/${input.id}/merge`, {
        method: 'POST',
        body: { keepContactId: input.keepContactId },
        schema: okResponseSchema,
      }),
    onSettled: refresh,
  });
  const dismiss = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/duplicates/${id}/dismiss`, { method: 'POST', schema: okResponseSchema }),
    onSettled: refresh,
  });

  if (!allowed) return <NoAccess />;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Possible duplicates"
        description="Customers who may be the same person. Nothing is merged until you decide."
      />
      {merge.isError ? <Alert tone="danger">{errorMessage(merge.error)}</Alert> : null}
      {dismiss.isError ? <Alert tone="danger">{errorMessage(dismiss.error)}</Alert> : null}
      {duplicates.isPending ? (
        <LoadingState label="Loading duplicates" />
      ) : duplicates.isError ? (
        <ErrorState
          title="Duplicates could not be loaded"
          action={<Button onClick={() => void duplicates.refetch()}>Try again</Button>}
        />
      ) : duplicates.data.items.length === 0 ? (
        <EmptyState title="Nothing to review" description="No possible duplicates right now." />
      ) : (
        duplicates.data.items.map((pair) => {
          const [first, second] = pair.contacts;
          if (!first || !second) return null;
          return (
            <Card key={pair.id} title={`${first.name} and ${second.name}`}>
              <div className="qr-stack">
                <p>{DUPLICATE_REASON_LABELS[pair.reason]}.</p>
                <div className="qr-grid-2">
                  {[first, second].map((person, index) => {
                    const other = index === 0 ? second : first;
                    return (
                      <div key={person.id} className="qr-stack">
                        <ContactSummary person={person} />
                        {canResolve ? (
                          <div>
                            <ConfirmButton
                              label={`Merge into ${person.name}`}
                              question={`Merge ${other.name} into ${person.name}? Requests, contact details and history are combined. This cannot be undone here.`}
                              confirmLabel="Merge"
                              variant="primary"
                              loading={
                                merge.isPending &&
                                merge.variables.id === pair.id &&
                                merge.variables.keepContactId === person.id
                              }
                              onConfirm={() =>
                                merge.mutate({ id: pair.id, keepContactId: person.id })
                              }
                            >
                              Keep this one
                            </ConfirmButton>
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                {canResolve ? (
                  <div>
                    <Button
                      variant="ghost"
                      aria-label={`${first.name} and ${second.name} are different people`}
                      loading={dismiss.isPending && dismiss.variables === pair.id}
                      onClick={() => dismiss.mutate(pair.id)}
                    >
                      They are different people
                    </Button>
                  </div>
                ) : null}
              </div>
            </Card>
          );
        })
      )}
    </div>
  );
}
