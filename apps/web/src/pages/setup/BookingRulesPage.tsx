import {
  calendarConnectionSchema,
  calendarConnectResponseSchema,
  okResponseSchema,
  schedulingSettingsResponseSchema,
  SLOT_SIZES,
} from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  CheckboxField,
  ConfirmButton,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { formatDate } from '../../lib/format';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

const REMINDER_CHOICES = [
  { hours: 48, label: 'Two days before' },
  { hours: 24, label: 'The day before' },
  { hours: 2, label: 'Two hours before' },
];

/** When visits may be booked, reminders, and the connected calendar. */
export function BookingRulesPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'settings:read');
  const canEdit = can(membership, 'settings:write');
  const seesCalendar = can(membership, 'integrations:read');
  const managesCalendar = can(membership, 'integrations:manage');

  const settings = useQuery({
    queryKey: key('scheduling-settings'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/scheduling-settings`, {
        schema: schedulingSettingsResponseSchema,
        signal,
      }),
  });
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/scheduling-settings`, {
        method: 'PUT',
        body,
        schema: schedulingSettingsResponseSchema,
      }),
    onSuccess: (data) => queryClient.setQueryData(key('scheduling-settings'), data),
  });
  const connection = useQuery({
    queryKey: key('calendar-connection'),
    enabled: allowed && seesCalendar,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/calendar-connection`, { schema: calendarConnectionSchema, signal }),
  });
  const connect = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/calendar-connection`, {
        method: 'POST',
        body: {},
        schema: calendarConnectResponseSchema,
      }),
    // The person continues at Google and comes back to the calendar page.
    onSuccess: (data) => window.location.assign(data.url),
  });
  const disconnect = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/calendar-connection`, { method: 'DELETE', schema: okResponseSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key('calendar-connection') }),
  });

  if (!allowed) return <NoAccess />;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    save.mutate({
      slotMinutes: Number(values.slotMinutes),
      defaultDurationMinutes: Number(values.defaultDurationMinutes),
      bufferMinutes: Number(values.bufferMinutes),
      minNoticeMinutes: Math.round(Number(values.minNoticeHours) * 60),
      maxDaysAhead: Number(values.maxDaysAhead),
      outOfPolicy: values.outOfPolicy,
      reminderHoursBefore: REMINDER_CHOICES.filter(
        (choice) => values[`reminder-${choice.hours}`] === 'on',
      ).map((choice) => choice.hours),
    });
  };
  const errors = fieldErrors(save.error);

  return (
    <div className="qr-stack">
      <PageHeader
        title="Booking rules"
        description="When visits can be booked, and what customers are told."
      />
      {settings.isPending ? (
        <LoadingState label="Loading booking rules" />
      ) : settings.isError ? (
        <ErrorState
          title="Booking rules could not be loaded"
          action={<Button onClick={() => void settings.refetch()}>Try again</Button>}
        />
      ) : (
        <Card title="Rules">
          <form className="qr-form" onSubmit={submit} noValidate>
            {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
            {save.isSuccess ? <Alert tone="success">Saved.</Alert> : null}
            <fieldset className="qr-fieldset" disabled={!canEdit}>
              <div className="qr-grid-2">
                <SelectField
                  label="Offer start times every"
                  name="slotMinutes"
                  defaultValue={String(settings.data.slotMinutes)}
                  options={SLOT_SIZES.map((minutes) => ({
                    value: String(minutes),
                    label: `${minutes} minutes`,
                  }))}
                />
                <TextField
                  label="Usual length of a visit (minutes)"
                  name="defaultDurationMinutes"
                  type="number"
                  min={15}
                  max={480}
                  defaultValue={settings.data.defaultDurationMinutes}
                  hint="Used for a service without its own duration."
                  error={errors.defaultDurationMinutes}
                />
                <TextField
                  label="Travel time kept free around a visit (minutes)"
                  name="bufferMinutes"
                  type="number"
                  min={0}
                  max={120}
                  defaultValue={settings.data.bufferMinutes}
                  error={errors.bufferMinutes}
                />
                <TextField
                  label="Shortest notice (hours)"
                  name="minNoticeHours"
                  type="number"
                  min={0}
                  max={168}
                  step="0.5"
                  defaultValue={settings.data.minNoticeMinutes / 60}
                  error={errors.minNoticeMinutes}
                />
                <TextField
                  label="Take bookings up to (days ahead)"
                  name="maxDaysAhead"
                  type="number"
                  min={1}
                  max={180}
                  defaultValue={settings.data.maxDaysAhead}
                  error={errors.maxDaysAhead}
                />
                <SelectField
                  label="A request outside these rules is"
                  name="outOfPolicy"
                  defaultValue={settings.data.outOfPolicy}
                  options={[
                    { value: 'approval', label: 'Held for a person to approve' },
                    { value: 'refuse', label: 'Refused' },
                  ]}
                  hint="Outside opening hours or your service area, too soon, too far ahead, or with nobody trained for the service."
                />
              </div>
              <fieldset className="qr-fieldset">
                <legend>Remind the customer by text</legend>
                {REMINDER_CHOICES.map((choice) => (
                  <CheckboxField
                    key={choice.hours}
                    label={choice.label}
                    name={`reminder-${choice.hours}`}
                    defaultChecked={settings.data.reminderHoursBefore.includes(choice.hours)}
                  />
                ))}
                <p className="qr-field__hint">
                  Sent only to customers who agreed to texts about their visit, and never to someone
                  who opted out.
                </p>
              </fieldset>
            </fieldset>
            {canEdit ? (
              <div>
                <Button type="submit" variant="primary" loading={save.isPending}>
                  Save booking rules
                </Button>
              </div>
            ) : null}
          </form>
        </Card>
      )}

      {seesCalendar ? (
        <Card title="Google Calendar">
          {connection.isPending ? (
            <LoadingState label="Loading calendar connection" />
          ) : connection.isError ? (
            <ErrorState
              title="The calendar connection could not be loaded"
              action={<Button onClick={() => void connection.refetch()}>Try again</Button>}
            />
          ) : (
            <div className="qr-stack">
              {connect.isError ? <Alert tone="danger">{errorMessage(connect.error)}</Alert> : null}
              {disconnect.isError ? (
                <Alert tone="danger">{errorMessage(disconnect.error)}</Alert>
              ) : null}
              {connection.data.connected ? (
                <>
                  <p>
                    Connected{connection.data.account ? ` as ${connection.data.account}` : ''}
                    {connection.data.connectedAt
                      ? ` since ${formatDate(connection.data.connectedAt)}`
                      : ''}
                    . Scheduled visits are added to this calendar.
                  </p>
                  {connection.data.failed > 0 ? (
                    <Alert tone="danger">
                      {connection.data.failed === 1
                        ? '1 visit could not be written to the calendar.'
                        : `${connection.data.failed} visits could not be written to the calendar.`}{' '}
                      Open the visit to try again.
                    </Alert>
                  ) : null}
                  {connection.data.pending > 0 ? (
                    <p className="qr-muted">
                      {connection.data.pending === 1
                        ? '1 visit is waiting to be written.'
                        : `${connection.data.pending} visits are waiting to be written.`}
                    </p>
                  ) : null}
                  {managesCalendar ? (
                    <div>
                      <ConfirmButton
                        question="Disconnect Google Calendar? Entries already there stay."
                        confirmLabel="Disconnect"
                        loading={disconnect.isPending}
                        onConfirm={() => disconnect.mutate()}
                      >
                        Disconnect
                      </ConfirmButton>
                    </div>
                  ) : null}
                </>
              ) : connection.data.available ? (
                <>
                  <p>
                    Connect a Google Calendar to see scheduled visits there. QuoteRing only adds and
                    changes its own entries; it does not read your other events.
                  </p>
                  {managesCalendar ? (
                    <div>
                      <Button
                        variant="primary"
                        loading={connect.isPending}
                        onClick={() => connect.mutate()}
                      >
                        Connect Google Calendar
                      </Button>
                    </div>
                  ) : (
                    <p className="qr-muted">An owner or admin can connect it.</p>
                  )}
                </>
              ) : (
                <p className="qr-muted">
                  Google Calendar is not set up on this server. Visits are kept in the QuoteRing
                  calendar.
                </p>
              )}
            </div>
          )}
        </Card>
      ) : null}
    </div>
  );
}
