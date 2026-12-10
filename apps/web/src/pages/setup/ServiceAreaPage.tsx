import {
  areaCheckResponseSchema,
  serviceAreaListSchema,
  type ServiceArea,
  type ServiceAreaKind,
} from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  ErrorState,
  LoadingState,
  PageHeader,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, formValues } from '../../lib/forms';
import { can, NoAccess } from '../../lib/session';
import { splitList, useTenantApi } from '../../lib/tenantApi';

const KINDS: Array<{ kind: ServiceAreaKind; label: string; hint: string }> = [
  {
    kind: 'postal_code',
    label: 'Postal codes',
    hint: 'Full postal codes you cover. One per line, or separated by commas.',
  },
  {
    kind: 'postal_prefix',
    label: 'Postal code areas',
    hint: 'The first part of a postal code, to cover every code that starts with it.',
  },
  { kind: 'city', label: 'Cities and towns', hint: 'Names of the places you cover.' },
];

type Drafts = Record<ServiceAreaKind, string>;

const toDrafts = (areas: ServiceArea[]): Drafts => ({
  postal_code: areas
    .filter((a) => a.kind === 'postal_code')
    .map((a) => a.value)
    .join('\n'),
  postal_prefix: areas
    .filter((a) => a.kind === 'postal_prefix')
    .map((a) => a.value)
    .join('\n'),
  city: areas
    .filter((a) => a.kind === 'city')
    .map((a) => a.value)
    .join('\n'),
});

function AreaEditor({
  areas,
  base,
  canEdit,
  onSaved,
}: {
  areas: ServiceArea[];
  base: string;
  canEdit: boolean;
  onSaved: (items: ServiceArea[]) => void;
}) {
  const [drafts, setDrafts] = useState<Drafts>(() => toDrafts(areas));
  const entries = () =>
    KINDS.flatMap(({ kind }) => splitList(drafts[kind]).map((value) => ({ kind, value })));
  const save = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/service-areas`, {
        method: 'PUT',
        body: { areas: entries() },
        schema: serviceAreaListSchema,
      }),
    onSuccess: (data) => {
      setDrafts(toDrafts(data.items));
      onSaved(data.items);
    },
  });
  // The server names each rejected entry by its position; show the entries themselves.
  const rejected = (() => {
    if (!save.isError) return [];
    const sent = entries();
    const details =
      (save.error as { details?: Array<{ path: string; message: string }> }).details ?? [];
    return details.flatMap((detail) => {
      const match = /^body\/areas\/(\d+)\//.exec(detail.path);
      const entry = match ? sent[Number(match[1])] : undefined;
      return entry ? [`${entry.value}: ${detail.message}`] : [];
    });
  })();

  return (
    <form
      className="qr-form"
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
      noValidate
    >
      {save.isError ? (
        <Alert tone="danger" title={errorMessage(save.error) ?? undefined}>
          {rejected.length > 0 ? (
            <ul>
              {rejected.slice(0, 10).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}
        </Alert>
      ) : null}
      {save.isSuccess ? <Alert tone="success">Service area saved.</Alert> : null}
      {KINDS.map(({ kind, label, hint }) => (
        <TextAreaField
          key={kind}
          label={label}
          hint={hint}
          value={drafts[kind]}
          readOnly={!canEdit}
          onChange={(event) => setDrafts((current) => ({ ...current, [kind]: event.target.value }))}
        />
      ))}
      {canEdit ? (
        <div>
          <Button type="submit" variant="primary" loading={save.isPending}>
            Save service area
          </Button>
        </div>
      ) : null}
    </form>
  );
}

export function ServiceAreaPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'settings:read');
  const areas = useQuery({
    queryKey: key('service-areas'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/service-areas`, { schema: serviceAreaListSchema, signal }),
  });
  const check = useMutation({
    mutationFn: (postalCode: string) =>
      apiRequest(`${base}/service-areas/check?postalCode=${encodeURIComponent(postalCode)}`, {
        schema: areaCheckResponseSchema,
      }),
  });

  if (!allowed) return <NoAccess />;
  const submitCheck = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const { postalCode } = formValues(event.currentTarget);
    if (postalCode?.trim()) check.mutate(postalCode.trim());
  };

  return (
    <div className="qr-stack">
      <PageHeader
        title="Service area"
        description="Where the business takes jobs. Customers outside this area are told so politely."
      />
      <Card title="Areas covered">
        {areas.isPending ? (
          <LoadingState label="Loading service area" />
        ) : areas.isError ? (
          <ErrorState
            title="The service area could not be loaded"
            action={<Button onClick={() => void areas.refetch()}>Try again</Button>}
          />
        ) : (
          <AreaEditor
            areas={areas.data.items}
            base={base}
            canEdit={can(membership, 'settings:write')}
            onSaved={(items) => {
              queryClient.setQueryData(key('service-areas'), { items });
              check.reset();
              void queryClient.invalidateQueries({ queryKey: key('onboarding') });
            }}
          />
        )}
      </Card>

      <Card title="Check a postal code">
        <form className="qr-form" onSubmit={submitCheck} noValidate>
          <TextField label="Postal code" name="postalCode" autoComplete="off" />
          <div>
            <Button type="submit" loading={check.isPending}>
              Check
            </Button>
          </div>
          <div role="status">
            {check.isError ? <Alert tone="danger">{errorMessage(check.error)}</Alert> : null}
            {check.isSuccess ? (
              check.data.covered ? (
                <Alert tone="success">Covered.</Alert>
              ) : check.data.reason === 'not_configured' ? (
                <Alert tone="warning">No service area has been saved yet.</Alert>
              ) : check.data.reason === 'unrecognised' ? (
                <Alert tone="warning">That does not look like a complete postal code.</Alert>
              ) : (
                <Alert tone="warning">Outside the service area.</Alert>
              )
            ) : null}
          </div>
        </form>
      </Card>
    </div>
  );
}
