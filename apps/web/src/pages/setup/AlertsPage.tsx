import {
  emergencySettingsResponseSchema,
  memberListSchema,
  NOTIFICATION_EVENT_LABELS,
  NOTIFICATION_EVENTS,
  notificationSettingsResponseSchema,
  serviceListSchema,
  teamSkillsSchema,
  memberSkillsSchema,
  ROLE_LABELS,
} from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  CheckboxField,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  Table,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { can, NoAccess } from '../../lib/session';
import { blankToNull, splitList, useTenantApi } from '../../lib/tenantApi';

const CONTACT_SLOTS = [0, 1, 2] as const;
const RECIPIENT_LABELS = {
  owners: 'Owners only',
  owners_and_managers: 'Owners and office managers',
  office: 'Owners, office managers and dispatchers',
} as const;

/** Emergency contacts and notification preferences. */
export function AlertsPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'settings:read');
  const canEdit = can(membership, 'settings:write');

  const emergency = useQuery({
    queryKey: key('emergency-settings'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/emergency-settings`, { schema: emergencySettingsResponseSchema, signal }),
  });
  const notifications = useQuery({
    queryKey: key('notification-settings'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/notification-settings`, {
        schema: notificationSettingsResponseSchema,
        signal,
      }),
  });
  const saveEmergency = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/emergency-settings`, {
        method: 'PUT',
        body,
        schema: emergencySettingsResponseSchema,
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(key('emergency-settings'), data);
      return queryClient.invalidateQueries({ queryKey: key('onboarding') });
    },
  });
  const saveNotifications = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/notification-settings`, {
        method: 'PUT',
        body,
        schema: notificationSettingsResponseSchema,
      }),
    onSuccess: (data) => queryClient.setQueryData(key('notification-settings'), data),
  });

  if (!allowed) return <NoAccess />;

  const submitEmergency = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    saveEmergency.mutate({
      enabled: values.enabled === 'on',
      contacts: CONTACT_SLOTS.flatMap((slot) => {
        const name = (values[`contactName${slot}`] ?? '').trim();
        const phone = (values[`contactPhone${slot}`] ?? '').trim();
        return name || phone ? [{ name, phone }] : [];
      }),
      escalateAfterMinutes: Number(values.escalateAfterMinutes),
      keywords: splitList(values.keywords ?? ''),
      customerMessage: blankToNull(values.customerMessage),
    });
  };
  const submitNotifications = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    saveNotifications.mutate({
      recipients: values.recipients,
      events: Object.fromEntries(
        NOTIFICATION_EVENTS.map((name) => [
          name,
          { email: values[`${name}-email`] === 'on', sms: values[`${name}-sms`] === 'on' },
        ]),
      ),
    });
  };
  const emergencyErrors = fieldErrors(saveEmergency.error);

  return (
    <div className="qr-stack">
      <PageHeader
        title="Emergencies and alerts"
        description="Who is reached when a customer reports an emergency, and what your team is told about."
      />

      <Card title="Emergency contacts">
        {emergency.isPending ? (
          <LoadingState label="Loading emergency settings" />
        ) : emergency.isError ? (
          <ErrorState
            title="Emergency settings could not be loaded"
            action={<Button onClick={() => void emergency.refetch()}>Try again</Button>}
          />
        ) : (
          <form className="qr-form" onSubmit={submitEmergency} noValidate>
            {saveEmergency.isError ? (
              <Alert tone="danger">
                {emergencyErrors.contacts ?? errorMessage(saveEmergency.error)}
              </Alert>
            ) : null}
            {saveEmergency.isSuccess ? <Alert tone="success">Saved.</Alert> : null}
            <fieldset className="qr-fieldset" disabled={!canEdit}>
              <CheckboxField
                label="Escalate emergencies to these people"
                name="enabled"
                defaultChecked={emergency.data.enabled}
                hint="They are texted in order, twice through the list, until one replies OK."
              />
              {CONTACT_SLOTS.map((slot) => {
                const contact = emergency.data.contacts[slot];
                return (
                  <div key={slot} className="qr-grid-2">
                    <TextField
                      label={`Contact ${slot + 1} name`}
                      name={`contactName${slot}`}
                      defaultValue={contact?.name ?? ''}
                      error={emergencyErrors[`contacts/${slot}/name`]}
                    />
                    <TextField
                      label={`Contact ${slot + 1} phone`}
                      name={`contactPhone${slot}`}
                      type="tel"
                      defaultValue={contact?.phone ?? ''}
                      hint={slot === 0 ? 'With the country code.' : undefined}
                      error={emergencyErrors[`contacts/${slot}/phone`]}
                    />
                  </div>
                );
              })}
              <div className="qr-grid-2">
                <TextField
                  label="Minutes before trying the next person"
                  name="escalateAfterMinutes"
                  type="number"
                  min={1}
                  max={60}
                  defaultValue={emergency.data.escalateAfterMinutes}
                  error={emergencyErrors.escalateAfterMinutes}
                />
                <TextField
                  label="Extra emergency words"
                  name="keywords"
                  defaultValue={emergency.data.keywords.join(', ')}
                  hint="Optional, separated by commas. Safety words such as gas leak are always recognised."
                />
              </div>
              <TextAreaField
                label="What the customer is told"
                name="customerMessage"
                rows={2}
                maxLength={300}
                defaultValue={emergency.data.customerMessage ?? ''}
                hint="Optional. Customers in danger are always told to call the emergency services first."
              />
            </fieldset>
            {canEdit ? (
              <div>
                <Button type="submit" variant="primary" loading={saveEmergency.isPending}>
                  Save emergency contacts
                </Button>
              </div>
            ) : null}
          </form>
        )}
      </Card>

      <Card title="Notifications">
        {notifications.isPending ? (
          <LoadingState label="Loading notification settings" />
        ) : notifications.isError ? (
          <ErrorState title="Notification settings could not be loaded" />
        ) : (
          <form className="qr-form" onSubmit={submitNotifications} noValidate>
            {saveNotifications.isError ? (
              <Alert tone="danger">{errorMessage(saveNotifications.error)}</Alert>
            ) : null}
            {saveNotifications.isSuccess ? <Alert tone="success">Saved.</Alert> : null}
            <fieldset className="qr-fieldset" disabled={!canEdit}>
              <SelectField
                label="Who is notified"
                name="recipients"
                defaultValue={notifications.data.recipients}
                options={Object.entries(RECIPIENT_LABELS).map(([value, label]) => ({
                  value,
                  label,
                }))}
              />
              <Table caption="Notification channels" columns={['Event', 'Email', 'Text message']}>
                {NOTIFICATION_EVENTS.map((name) => (
                  <tr key={name}>
                    <td>{NOTIFICATION_EVENT_LABELS[name]}</td>
                    <td>
                      <CheckboxField
                        label="Email"
                        aria-label={`${NOTIFICATION_EVENT_LABELS[name]} by email`}
                        name={`${name}-email`}
                        defaultChecked={notifications.data.events[name].email}
                      />
                    </td>
                    <td>
                      <CheckboxField
                        label="Text"
                        aria-label={`${NOTIFICATION_EVENT_LABELS[name]} by text message`}
                        name={`${name}-sms`}
                        defaultChecked={notifications.data.events[name].sms}
                      />
                    </td>
                  </tr>
                ))}
              </Table>
            </fieldset>
            {canEdit ? (
              <div>
                <Button type="submit" variant="primary" loading={saveNotifications.isPending}>
                  Save notifications
                </Button>
              </div>
            ) : null}
          </form>
        )}
      </Card>
    </div>
  );
}

/** Which services each team member can carry out. Used later to offer the right person a job. */
export function SkillsPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'members:read') && can(membership, 'settings:read');
  const canEdit = can(membership, 'members:manage');
  const [editing, setEditing] = useState<string | null>(null);

  const members = useQuery({
    queryKey: key('members'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(`${base}/members`, { schema: memberListSchema, signal }),
  });
  const services = useQuery({
    queryKey: key('services'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(`${base}/services`, { schema: serviceListSchema, signal }),
  });
  const skills = useQuery({
    queryKey: key('team-skills'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/team-skills`, { schema: teamSkillsSchema, signal }),
  });
  const save = useMutation({
    mutationFn: (input: { membershipId: string; serviceIds: string[] }) =>
      apiRequest(`${base}/members/${input.membershipId}/skills`, {
        method: 'PUT',
        body: { serviceIds: input.serviceIds },
        schema: memberSkillsSchema,
      }),
    onSuccess: () => {
      setEditing(null);
      return queryClient.invalidateQueries({ queryKey: key('team-skills') });
    },
  });

  if (!allowed) return <NoAccess />;
  if (members.isPending || services.isPending || skills.isPending) {
    return <LoadingState label="Loading team skills" />;
  }
  if (members.isError || services.isError || skills.isError) {
    return <ErrorState title="Team skills could not be loaded" />;
  }
  const offered = services.data.items.filter((service) => service.active);
  const skillsOf = (membershipId: string) =>
    skills.data.items.find((item) => item.membershipId === membershipId)?.serviceIds ?? [];
  const editingMember = members.data.items.find((member) => member.id === editing);

  return (
    <div className="qr-stack">
      <PageHeader title="Team skills" description="Which services each person can carry out." />
      <Card title="Team">
        <Table caption="Team skills" columns={['Name', 'Role', 'Services', 'Actions']}>
          {members.data.items.map((member) => {
            const names = offered
              .filter((service) => skillsOf(member.id).includes(service.id))
              .map((service) => service.name);
            return (
              <tr key={member.id}>
                <td>{member.name}</td>
                <td>{ROLE_LABELS[member.role]}</td>
                <td>{names.length > 0 ? names.join(', ') : 'None chosen'}</td>
                <td>
                  {canEdit ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Choose services for ${member.name}`}
                      onClick={() => setEditing(member.id)}
                    >
                      Choose
                    </Button>
                  ) : (
                    <span className="qr-muted">None</span>
                  )}
                </td>
              </tr>
            );
          })}
        </Table>
      </Card>

      {canEdit && editingMember ? (
        <Card title={`Services ${editingMember.name} can carry out`} headingLevel={3}>
          <form
            key={editingMember.id}
            className="qr-form"
            onSubmit={(event) => {
              event.preventDefault();
              const values = formValues(event.currentTarget);
              save.mutate({
                membershipId: editingMember.id,
                serviceIds: offered
                  .filter((service) => values[`service-${service.id}`] === 'on')
                  .map((service) => service.id),
              });
            }}
          >
            {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
            {offered.length === 0 ? <p>Add services first.</p> : null}
            {offered.map((service) => (
              <CheckboxField
                key={service.id}
                label={service.name}
                name={`service-${service.id}`}
                defaultChecked={skillsOf(editingMember.id).includes(service.id)}
              />
            ))}
            <div className="qr-row">
              <Button type="submit" variant="primary" loading={save.isPending}>
                Save skills
              </Button>
              <Button variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
            </div>
          </form>
        </Card>
      ) : null}
    </div>
  );
}
