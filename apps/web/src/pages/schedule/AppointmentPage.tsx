import {
  APPOINTMENT_STATUS_LABELS,
  appointmentDetailSchema,
  appointmentSchema,
  okResponseSchema,
  POLICY_REASON_LABELS,
  slotListSchema,
  SYNC_STATUS_LABELS,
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
  SelectField,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError, apiRequest } from '../../lib/api';
import { AddressLink, PhoneLink } from '../../lib/contact';
import { errorMessage } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { formatVisit, STATUS_TONES, SYNC_TONES } from '../../lib/schedule';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';
import { EvidenceSection } from '../leads/EvidenceSection';
import { TimePicker, type TimeChoice } from './TimePicker';

/** One visit: what the technician needs to know, and what can be done with it. */
export function AppointmentPage() {
  const { membership, base, key } = useTenantApi();
  const { appointmentId = '' } = useParams();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'appointments:read_assigned');
  const canWrite = can(membership, 'appointments:write');
  const [moving, setMoving] = useState(false);
  const [time, setTime] = useState<TimeChoice>({ startsAt: null, technicianMembershipId: null });
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [approver, setApprover] = useState('');
  // Read once when the page opens: whether the visit has started by now.
  const [openedAt] = useState(() => Date.now());

  const detail = useQuery({
    queryKey: key('appointments', 'detail', appointmentId),
    enabled: allowed,
    retry: false,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/appointments/${appointmentId}`, {
        schema: appointmentDetailSchema,
        signal,
      }),
  });
  const pending = detail.data?.appointment.status === 'pending_approval';
  const day = detail.data?.appointment.startsAt.slice(0, 10) ?? '';
  // Everyone who does visits, for choosing who goes when a request is approved.
  const team = useQuery({
    queryKey: key('slots', 'team', day),
    enabled: allowed && canWrite && pending,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/appointments/slots?from=${day}&days=1`, {
        schema: slotListSchema,
        signal,
      }),
  });
  const invalidate = () => {
    setMoving(false);
    return queryClient.invalidateQueries({ queryKey: key('appointments') });
  };
  const act = useMutation({
    mutationFn: (input: { path: string; method?: 'POST' | 'PUT'; body?: unknown }) =>
      apiRequest(`${base}/appointments/${appointmentId}/${input.path}`, {
        method: input.method ?? 'POST',
        body: input.body ?? {},
        schema: appointmentSchema,
      }),
    onSuccess: invalidate,
  });
  const retry = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/appointments/${appointmentId}/calendar-retry`, {
        method: 'POST',
        body: {},
        schema: okResponseSchema,
      }),
    onSuccess: invalidate,
  });

  const addNote = useMutation({
    mutationFn: (text: string) =>
      apiRequest(`${base}/appointments/${appointmentId}/notes`, {
        method: 'POST',
        body: { text },
        schema: appointmentDetailSchema,
      }),
    onSuccess: (data) => {
      setNote('');
      queryClient.setQueryData(key('appointments', 'detail', appointmentId), data);
      return queryClient.invalidateQueries({ queryKey: key('leads') });
    },
  });

  if (!allowed) return <NoAccess />;
  const link = (to: string) => `/t/${membership.tenantId}/${to}`;
  if (detail.isPending) return <LoadingState label="Loading visit" />;
  if (detail.isError) {
    const missing = detail.error instanceof ApiError && detail.error.status === 404;
    return (
      <ErrorState
        title={missing ? 'This visit was not found' : 'The visit could not be loaded'}
        action={
          <Link className="qr-link" to={link('calendar')}>
            Back to the calendar
          </Link>
        }
      />
    );
  }

  const { appointment, brief, visitNotes } = detail.data;
  const upcoming = appointment.status === 'scheduled' || appointment.status === 'pending_approval';
  const started = new Date(appointment.startsAt).getTime() <= openedAt;
  const busy = act.isPending || retry.isPending;
  const failure = act.error ?? retry.error;

  return (
    <div className="qr-stack">
      <PageHeader
        title={`${appointment.serviceName ?? 'Visit'}: ${appointment.contactName}`}
        description={formatVisit(appointment.startsAt, appointment.timeZone)}
        actions={
          <span className="qr-row">
            {appointment.isEmergency ? <Badge tone="danger">Emergency</Badge> : null}
            <Badge tone={STATUS_TONES[appointment.status]}>
              {APPOINTMENT_STATUS_LABELS[appointment.status]}
            </Badge>
          </span>
        }
      />
      <p>
        <Link className="qr-link" to={link('calendar')}>
          Back to the calendar
        </Link>
      </p>
      {failure ? <Alert tone="danger">{errorMessage(failure)}</Alert> : null}
      {appointment.status === 'pending_approval' ? (
        <Alert tone="warning" title="Waiting for approval">
          This time is outside the booking rules:{' '}
          {appointment.policyReasons.map((item) => POLICY_REASON_LABELS[item]).join(', ')}. Nothing
          has been sent to the customer.
        </Alert>
      ) : null}
      {appointment.syncStatus === 'failed' ? (
        <Alert tone="danger" title="This visit is not in the connected calendar">
          <p>The calendar could not be reached. The visit itself is saved.</p>
          {canWrite ? (
            <Button size="sm" loading={busy} onClick={() => retry.mutate()}>
              Try the calendar again
            </Button>
          ) : null}
        </Alert>
      ) : null}

      <Card title="Details">
        <dl className="qr-facts">
          <dt>When</dt>
          <dd>
            {formatVisit(appointment.startsAt, appointment.timeZone)} to{' '}
            {formatVisit(appointment.endsAt, appointment.timeZone)}
          </dd>
          <dt>Technician</dt>
          <dd>{appointment.technicianName ?? 'Not chosen yet'}</dd>
          <dt>Address</dt>
          <dd>
            {appointment.address || appointment.postalCode ? (
              <AddressLink
                address={[appointment.address, appointment.postalCode].filter(Boolean).join(', ')}
              />
            ) : (
              'Not given'
            )}
          </dd>
          <dt>Phone</dt>
          <dd>{brief.phone ? <PhoneLink phone={brief.phone} /> : 'Not given'}</dd>
          {brief.email ? (
            <>
              <dt>Email</dt>
              <dd>{brief.email}</dd>
            </>
          ) : null}
          {appointment.notes ? (
            <>
              <dt>Notes</dt>
              <dd>{appointment.notes}</dd>
            </>
          ) : null}
          {appointment.cancelReason ? (
            <>
              <dt>Cancelled because</dt>
              <dd>{appointment.cancelReason}</dd>
            </>
          ) : null}
          {appointment.syncStatus !== 'not_needed' ? (
            <>
              <dt>Connected calendar</dt>
              <dd>
                <Badge tone={SYNC_TONES[appointment.syncStatus]}>
                  {SYNC_STATUS_LABELS[appointment.syncStatus]}
                </Badge>
              </dd>
            </>
          ) : null}
        </dl>
        {appointment.leadId && can(membership, 'leads:read') ? (
          <p>
            <Link className="qr-link" to={link(`leads/${appointment.leadId}`)}>
              Open the lead
            </Link>
          </p>
        ) : null}
      </Card>

      {appointment.leadId ? <EvidenceSection leadId={appointment.leadId} /> : null}

      <Card title="Notes from the visit">
        <div className="qr-stack">
          {visitNotes.length === 0 ? (
            <p className="qr-muted">No notes yet.</p>
          ) : (
            <ul className="qr-stack" style={{ listStyle: 'none', padding: 0 }}>
              {visitNotes.map((item) => (
                <li key={item.id}>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{item.text}</div>
                  <div className="qr-muted">
                    {item.authorName ?? 'A former team member'}, {formatDateTime(item.createdAt)}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <form
            className="qr-form"
            aria-label="Add a note"
            onSubmit={(event) => {
              event.preventDefault();
              if (note.trim() !== '') addNote.mutate(note.trim());
            }}
          >
            {addNote.isError ? <Alert tone="danger">{errorMessage(addNote.error)}</Alert> : null}
            <TextAreaField
              label="Note"
              rows={3}
              maxLength={2000}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              hint="For the team. The customer does not see it."
            />
            <div>
              <Button type="submit" loading={addNote.isPending}>
                Save note
              </Button>
            </div>
          </form>
        </div>
      </Card>

      <Card title="What the customer asked for">
        {brief.request || brief.summary || brief.answers.length > 0 ? (
          <div className="qr-stack">
            {brief.request ? <p>{brief.request}</p> : null}
            {brief.summary ? <p>{brief.summary}</p> : null}
            {brief.answers.length > 0 ? (
              <dl className="qr-facts">
                {brief.answers.map((item) => (
                  <Fragment key={item.question}>
                    <dt>{item.question}</dt>
                    <dd>{item.answer}</dd>
                  </Fragment>
                ))}
              </dl>
            ) : null}
          </div>
        ) : (
          <p className="qr-muted">Nothing was recorded.</p>
        )}
      </Card>

      {appointment.status === 'scheduled' && started ? (
        <Card title="How did it go?">
          <span className="qr-row">
            <Button
              variant="primary"
              loading={busy}
              onClick={() => act.mutate({ path: 'outcome', body: { outcome: 'completed' } })}
            >
              Visit completed
            </Button>
            <ConfirmButton
              question="Record that the customer was not there?"
              confirmLabel="Record no-show"
              loading={busy}
              onConfirm={() => act.mutate({ path: 'outcome', body: { outcome: 'no_show' } })}
            >
              Customer was not there
            </ConfirmButton>
          </span>
        </Card>
      ) : null}

      {canWrite && pending ? (
        <Card title="Approve this request">
          <div className="qr-stack">
            <SelectField
              label="Who goes"
              value={approver}
              onChange={(event) => setApprover(event.target.value)}
              options={[
                {
                  value: '',
                  label: appointment.technicianName
                    ? `${appointment.technicianName} (as requested)`
                    : 'Choose a technician',
                },
                ...(team.data?.technicians ?? []).map((member) => ({
                  value: member.membershipId,
                  label: member.name,
                })),
              ]}
            />
            <div>
              <Button
                variant="primary"
                loading={busy}
                onClick={() =>
                  act.mutate({
                    path: 'approve',
                    body: { technicianMembershipId: approver || null },
                  })
                }
              >
                Approve and schedule
              </Button>
            </div>
          </div>
        </Card>
      ) : null}

      {canWrite && upcoming ? (
        <Card title="Change this visit">
          <div className="qr-stack">
            {moving ? (
              <>
                <TimePicker
                  serviceId={appointment.serviceId}
                  initialDate={day}
                  onChange={setTime}
                />
                <span className="qr-row">
                  <Button
                    variant="primary"
                    loading={busy}
                    disabled={!time.startsAt}
                    onClick={() =>
                      act.mutate({
                        path: 'time',
                        method: 'PUT',
                        body: {
                          startsAt: time.startsAt,
                          technicianMembershipId: time.technicianMembershipId,
                        },
                      })
                    }
                  >
                    Save new time
                  </Button>
                  <Button onClick={() => setMoving(false)}>Keep the current time</Button>
                </span>
              </>
            ) : (
              <div>
                <Button onClick={() => setMoving(true)}>Move to another time</Button>
              </div>
            )}
            <TextField
              label="Reason for cancelling"
              value={reason}
              maxLength={300}
              onChange={(event) => setReason(event.target.value)}
              hint="Kept with the visit. The customer is told only that it was cancelled."
            />
            <div>
              <Button
                variant="danger"
                loading={busy}
                disabled={reason.trim() === ''}
                onClick={() => act.mutate({ path: 'cancel', body: { reason: reason.trim() } })}
              >
                Cancel visit
              </Button>
            </div>
          </div>
        </Card>
      ) : null}
    </div>
  );
}
