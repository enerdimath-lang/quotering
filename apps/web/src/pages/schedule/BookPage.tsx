import { appointmentSchema, leadDetailSchema, serviceListSchema } from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  CheckboxField,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { can, NoAccess } from '../../lib/session';
import { blankToNull, useTenantApi } from '../../lib/tenantApi';
import { TimePicker, type TimeChoice } from './TimePicker';

/** Books a visit for a lead. Opened from the lead's page. */
export function BookPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const allowed = can(membership, 'appointments:write');
  const [params] = useSearchParams();
  const leadId = params.get('leadId');
  // One key for this form: pressing the button twice books one visit.
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [serviceId, setServiceId] = useState<string | null | undefined>(undefined);
  const [time, setTime] = useState<TimeChoice>({ startsAt: null, technicianMembershipId: null });
  const [timeError, setTimeError] = useState<string | undefined>();

  const lead = useQuery({
    queryKey: key('leads', 'detail', leadId ?? ''),
    enabled: allowed && leadId !== null,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/leads/${leadId ?? ''}`, { schema: leadDetailSchema, signal }),
  });
  const services = useQuery({
    queryKey: key('services'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(`${base}/services`, { schema: serviceListSchema, signal }),
  });
  const link = (to: string) => `/t/${membership.tenantId}/${to}`;
  const book = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/appointments`, { method: 'POST', body, schema: appointmentSchema }),
    onSuccess: async (appointment) => {
      await queryClient.invalidateQueries({ queryKey: key('appointments') });
      await queryClient.invalidateQueries({ queryKey: key('leads') });
      await navigate(link(`calendar/${appointment.id}`));
    },
  });

  if (!allowed) return <NoAccess />;
  if (leadId === null) {
    return (
      <div className="qr-stack">
        <PageHeader title="Book a visit" />
        <EmptyState
          title="Start from a lead"
          description="Open the customer's lead and choose Book a visit."
          action={
            <Link className="qr-link" to={link('leads')}>
              Go to leads
            </Link>
          }
        />
      </div>
    );
  }
  if (lead.isPending || services.isPending) return <LoadingState label="Loading" />;
  if (lead.isError || services.isError) {
    return (
      <ErrorState
        title="The booking form could not be loaded"
        action={<Button onClick={() => void lead.refetch()}>Try again</Button>}
      />
    );
  }

  const active = services.data.items.filter((service) => service.active);
  const chosenService =
    serviceId === undefined
      ? (active.find((service) => service.id === lead.data.lead.serviceId)?.id ?? null)
      : serviceId;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!time.startsAt) {
      setTimeError('Choose a day and a start time.');
      return;
    }
    setTimeError(undefined);
    const values = formValues(event.currentTarget);
    book.mutate({
      leadId,
      serviceId: chosenService,
      startsAt: time.startsAt,
      technicianMembershipId: time.technicianMembershipId,
      address: blankToNull(values.address),
      postalCode: blankToNull(values.postalCode),
      notes: blankToNull(values.notes),
      isEmergency: values.isEmergency === 'on',
      remindersConsent: values.remindersConsent === 'on',
      idempotencyKey,
    });
  };
  const errors = fieldErrors(book.error);

  return (
    <div className="qr-stack">
      <PageHeader
        title={`Book a visit for ${lead.data.contact.name}`}
        description="Free times follow your opening hours, booking rules and who is trained for the service."
      />
      <p>
        <Link className="qr-link" to={link(`leads/${leadId}`)}>
          Back to the lead
        </Link>
      </p>
      <Card title="Visit">
        <form className="qr-form" onSubmit={submit} noValidate>
          {book.isError ? <Alert tone="danger">{errorMessage(book.error)}</Alert> : null}
          {timeError ? <Alert tone="danger">{timeError}</Alert> : null}
          <SelectField
            label="Service"
            value={chosenService ?? ''}
            onChange={(event) => {
              setServiceId(event.target.value || null);
              setTime({ startsAt: null, technicianMembershipId: null });
            }}
            options={[
              { value: '', label: 'No particular service' },
              ...active.map((service) => ({ value: service.id, label: service.name })),
            ]}
          />
          <TimePicker key={chosenService ?? 'any'} serviceId={chosenService} onChange={setTime} />
          <div className="qr-grid-2">
            <TextField label="Address" name="address" maxLength={300} error={errors.address} />
            <TextField
              label="Postal code"
              name="postalCode"
              maxLength={12}
              defaultValue={lead.data.lead.postalCode ?? ''}
              error={errors.postalCode}
            />
          </div>
          <TextAreaField
            label="Notes for the technician"
            name="notes"
            rows={3}
            maxLength={1000}
            error={errors.notes}
          />
          <CheckboxField
            label="This is an emergency"
            name="isEmergency"
            hint="Emergency visits for a service marked for emergencies can be booked outside opening hours."
          />
          <CheckboxField
            label="The customer agreed to text messages about this visit"
            name="remindersConsent"
            hint="A confirmation and reminders are sent only when this is ticked, and never to someone who opted out."
          />
          <div>
            <Button type="submit" variant="primary" loading={book.isPending}>
              Book visit
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
