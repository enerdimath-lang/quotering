import {
  businessProfileSchema,
  COUNTRIES,
  COUNTRY_LABELS,
  CURRENCIES,
  INDUSTRIES,
  INDUSTRY_LABELS,
  locationListSchema,
  locationSchema,
  okResponseSchema,
  postalExample,
  tenantSchema,
  type Location,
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
  SelectField,
  Table,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { can, ME_KEY, NoAccess } from '../../lib/session';
import { blankToNull, useTenantApi } from '../../lib/tenantApi';
import { EvidenceSettingsCard } from '../leads/EvidenceSection';

function timeZones(): string[] {
  try {
    return Intl.supportedValuesOf('timeZone');
  } catch {
    return ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'];
  }
}
const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function BusinessSettingsPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'tenant:update');
  const locationForm = useRef<HTMLFormElement>(null);
  const [editing, setEditing] = useState<Location | null>(null);
  const zones = useMemo(() => timeZones().map((zone) => ({ value: zone, label: zone })), []);

  const tenant = useQuery({
    queryKey: key('details'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(base, { schema: tenantSchema, signal }),
  });
  const profile = useQuery({
    queryKey: key('profile'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/profile`, { schema: businessProfileSchema, signal }),
  });
  const locations = useQuery({
    queryKey: key('locations'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/locations`, { schema: locationListSchema, signal }),
  });

  const refreshChecklist = () => queryClient.invalidateQueries({ queryKey: key('onboarding') });

  const saveName = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest(base, { method: 'PATCH', body, schema: tenantSchema }),
    onSuccess: (data) => {
      queryClient.setQueryData(key('details'), data);
      // The business name also appears in the navigation.
      return queryClient.invalidateQueries({ queryKey: ME_KEY });
    },
  });
  const saveProfile = useMutation({
    mutationFn: (values: Record<string, string>) =>
      apiRequest(`${base}/profile`, {
        method: 'PUT',
        body: {
          legalName: blankToNull(values.legalName),
          phone: blankToNull(values.phone),
          email: blankToNull(values.email),
          website: blankToNull(values.website),
          industry: values.industry,
          country: values.country,
          timeZone: values.timeZone,
          currency: values.currency,
        },
        schema: businessProfileSchema,
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(key('profile'), data);
      return refreshChecklist();
    },
  });
  const addLocation = useMutation({
    mutationFn: (values: Record<string, string>) =>
      apiRequest(editing ? `${base}/locations/${editing.id}` : `${base}/locations`, {
        method: editing ? 'PUT' : 'POST',
        body: {
          name: values.name,
          line1: values.line1,
          line2: blankToNull(values.line2),
          city: values.city,
          region: blankToNull(values.region),
          postalCode: values.postalCode,
          // The main location stays the main one until another takes its place.
          isPrimary: editing?.isPrimary === true || values.isPrimary === 'on',
        },
        schema: locationSchema,
      }),
    onSuccess: () => {
      locationForm.current?.reset();
      setEditing(null);
      void refreshChecklist();
      return queryClient.invalidateQueries({ queryKey: key('locations') });
    },
  });
  const removeLocation = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/locations/${id}`, { method: 'DELETE', schema: okResponseSchema }),
    onSettled: () => {
      setEditing(null);
      void refreshChecklist();
      return queryClient.invalidateQueries({ queryKey: key('locations') });
    },
  });

  if (!allowed) return <NoAccess />;
  const submit =
    (mutate: (values: Record<string, string>) => void) => (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      mutate(formValues(event.currentTarget));
    };

  if (tenant.isPending || profile.isPending || locations.isPending) {
    return <LoadingState label="Loading business details" />;
  }
  if (tenant.isError || profile.isError || locations.isError) {
    return (
      <ErrorState
        title="Business details could not be loaded"
        action={
          <Button
            onClick={() => {
              void tenant.refetch();
              void profile.refetch();
              void locations.refetch();
            }}
          >
            Try again
          </Button>
        }
      />
    );
  }

  const p = profile.data;
  const profileErrors = fieldErrors(saveProfile.error);
  const locationErrors = fieldErrors(addLocation.error);

  return (
    <div className="qr-stack">
      <PageHeader
        title="Business details"
        description="Who the business is, where it works and how it is reached."
      />

      <Card title="Name">
        <form className="qr-form" onSubmit={submit(saveName.mutate)} noValidate>
          {saveName.isError ? <Alert tone="danger">{errorMessage(saveName.error)}</Alert> : null}
          {saveName.isSuccess ? <Alert tone="success">Saved.</Alert> : null}
          <TextField
            label="Business name"
            name="name"
            defaultValue={tenant.data.name}
            autoComplete="organization"
            required
            error={fieldErrors(saveName.error).name}
          />
          <div>
            <Button type="submit" variant="primary" loading={saveName.isPending}>
              Save name
            </Button>
          </div>
        </form>
      </Card>

      <Card title="Contact and region">
        <form className="qr-form" onSubmit={submit(saveProfile.mutate)} noValidate>
          {saveProfile.isError ? (
            <Alert tone="danger">{errorMessage(saveProfile.error)}</Alert>
          ) : null}
          {saveProfile.isSuccess ? <Alert tone="success">Saved.</Alert> : null}
          <div className="qr-grid-2">
            <SelectField
              label="Trade"
              name="industry"
              defaultValue={p.industry ?? 'plumbing'}
              options={INDUSTRIES.map((value) => ({ value, label: INDUSTRY_LABELS[value] }))}
              error={profileErrors.industry}
            />
            <TextField
              label="Registered business name"
              name="legalName"
              defaultValue={p.legalName ?? ''}
              hint="Optional. Shown on quotes."
              error={profileErrors.legalName}
            />
            <TextField
              label="Business phone"
              name="phone"
              type="tel"
              autoComplete="tel"
              defaultValue={p.phone ?? ''}
              hint="With the country code, for example +1 415 555 0123."
              error={profileErrors.phone}
            />
            <TextField
              label="Business email"
              name="email"
              type="email"
              defaultValue={p.email ?? ''}
              error={profileErrors.email}
            />
            <TextField
              label="Website"
              name="website"
              type="url"
              defaultValue={p.website ?? ''}
              hint="Optional. Start with https://"
              error={profileErrors.website}
            />
            <SelectField
              label="Country"
              name="country"
              defaultValue={p.country ?? 'US'}
              options={COUNTRIES.map((value) => ({ value, label: COUNTRY_LABELS[value] }))}
              error={profileErrors.country}
            />
            <SelectField
              label="Time zone"
              name="timeZone"
              defaultValue={p.timeZone ?? browserTimeZone()}
              options={zones}
              hint="Opening hours and appointment times use this time zone."
              error={profileErrors.timeZone}
            />
            <SelectField
              label="Currency"
              name="currency"
              defaultValue={p.currency ?? 'USD'}
              options={CURRENCIES.map((value) => ({ value, label: value }))}
              error={profileErrors.currency}
            />
          </div>
          <div>
            <Button type="submit" variant="primary" loading={saveProfile.isPending}>
              Save details
            </Button>
          </div>
        </form>
      </Card>

      <Card title="Locations">
        <div className="qr-stack">
          {removeLocation.isError ? (
            <Alert tone="danger">{errorMessage(removeLocation.error)}</Alert>
          ) : null}
          {locations.data.items.length === 0 ? (
            <EmptyState
              title="No locations yet"
              description="Add the address the business operates from."
            />
          ) : (
            <Table caption="Locations" columns={['Name', 'Address', 'Actions']}>
              {locations.data.items.map((location) => (
                <tr key={location.id}>
                  <td>
                    {location.name} {location.isPrimary ? <Badge tone="info">Main</Badge> : null}
                  </td>
                  <td>
                    {[location.line1, location.line2, location.city, location.region]
                      .filter(Boolean)
                      .join(', ')}{' '}
                    {location.postalCode}
                  </td>
                  <td>
                    <span className="qr-row">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Change ${location.name}`}
                        onClick={() => {
                          addLocation.reset();
                          setEditing(location);
                        }}
                      >
                        Change
                      </Button>
                      <ConfirmButton
                        label={`Remove ${location.name}`}
                        question={`Remove ${location.name}?`}
                        confirmLabel="Remove"
                        loading={
                          removeLocation.isPending && removeLocation.variables === location.id
                        }
                        onConfirm={() => removeLocation.mutate(location.id)}
                      >
                        Remove
                      </ConfirmButton>
                    </span>
                  </td>
                </tr>
              ))}
            </Table>
          )}

          {p.country ? (
            <form
              key={editing?.id ?? 'new'}
              ref={locationForm}
              className="qr-form"
              aria-label={editing ? `Change ${editing.name}` : 'Add a location'}
              onSubmit={submit(addLocation.mutate)}
              noValidate
            >
              <h3 className="qr-card__title">
                {editing ? `Change ${editing.name}` : 'Add a location'}
              </h3>
              {addLocation.isError ? (
                <Alert tone="danger">{errorMessage(addLocation.error)}</Alert>
              ) : null}
              <div className="qr-grid-2">
                <TextField
                  label="Location name"
                  name="name"
                  defaultValue={editing?.name ?? ''}
                  autoFocus={editing !== null}
                  required
                  error={locationErrors.name}
                />
                <TextField
                  label="Street address"
                  name="line1"
                  defaultValue={editing?.line1 ?? ''}
                  autoComplete="address-line1"
                  required
                  error={locationErrors.line1}
                />
                <TextField
                  label="Address line 2"
                  name="line2"
                  defaultValue={editing?.line2 ?? ''}
                  autoComplete="address-line2"
                />
                <TextField
                  label="City"
                  name="city"
                  defaultValue={editing?.city ?? ''}
                  autoComplete="address-level2"
                  required
                  error={locationErrors.city}
                />
                <TextField
                  label="State or region"
                  name="region"
                  defaultValue={editing?.region ?? ''}
                  autoComplete="address-level1"
                />
                <TextField
                  label="Postal code"
                  name="postalCode"
                  defaultValue={editing?.postalCode ?? ''}
                  autoComplete="postal-code"
                  required
                  hint={
                    postalExample(p.country) ? `For example ${postalExample(p.country)}` : undefined
                  }
                  error={locationErrors.postalCode}
                />
              </div>
              {editing?.isPrimary ? null : (
                <CheckboxField label="Make this the main location" name="isPrimary" />
              )}
              <div className="qr-row">
                <Button type="submit" loading={addLocation.isPending}>
                  {editing ? 'Save location' : 'Add location'}
                </Button>
                {editing ? (
                  <Button variant="ghost" onClick={() => setEditing(null)}>
                    Cancel
                  </Button>
                ) : null}
              </div>
            </form>
          ) : (
            <Alert>Save the contact and region details above before adding a location.</Alert>
          )}
        </div>
      </Card>
      <EvidenceSettingsCard />
    </div>
  );
}
