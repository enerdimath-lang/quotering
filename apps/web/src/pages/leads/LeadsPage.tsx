import {
  LEAD_SOURCE_LABELS,
  LEAD_SOURCES,
  LEAD_STATUS_LABELS,
  LEAD_STATUSES,
  leadCountsSchema,
  leadDetailSchema,
  leadPageSchema,
  MANUAL_LEAD_SOURCES,
  serviceListSchema,
  type LeadStatus,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CheckboxField,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  Table,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { LIST_REFRESH_MS } from '../../lib/queryClient';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

export const STATUS_TONES: Record<LeadStatus, 'info' | 'warning' | 'success' | 'neutral'> = {
  new: 'info',
  contacted: 'warning',
  qualified: 'warning',
  booked: 'success',
  won: 'success',
  lost: 'neutral',
};

export function StatusBadge({ status }: { status: LeadStatus }) {
  const tone = STATUS_TONES[status];
  return tone === 'neutral' ? (
    <Badge>{LEAD_STATUS_LABELS[status]}</Badge>
  ) : (
    <Badge tone={tone}>{LEAD_STATUS_LABELS[status]}</Badge>
  );
}

const FILTERS = ['status', 'source', 'assigned', 'q'] as const;

export function LeadsPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const allowed = can(membership, 'leads:read');
  const canWrite = can(membership, 'leads:write');
  const [params, setParams] = useSearchParams();
  const [adding, setAdding] = useState(false);

  // Filters live in the address, so a filtered list can be bookmarked and shared.
  const filters = Object.fromEntries(
    FILTERS.flatMap((name) => {
      const value = params.get(name);
      return value ? [[name, value]] : [];
    }),
  ) as Partial<Record<(typeof FILTERS)[number], string>>;
  const queryString = new URLSearchParams(filters).toString();

  const leads = useInfiniteQuery({
    queryKey: key('leads', queryString),
    enabled: allowed,
    refetchInterval: LIST_REFRESH_MS,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const query = new URLSearchParams(filters);
      if (pageParam) query.set('cursor', pageParam);
      return apiRequest(`${base}/leads?${query.toString()}`, { schema: leadPageSchema, signal });
    },
    getNextPageParam: (last) => last.nextCursor,
  });
  const counts = useQuery({
    queryKey: key('leads', 'counts'),
    enabled: allowed,
    refetchInterval: LIST_REFRESH_MS,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/leads/counts`, { schema: leadCountsSchema, signal }),
  });
  const services = useQuery({
    queryKey: key('services'),
    enabled: adding && can(membership, 'settings:read'),
    queryFn: ({ signal }) => apiRequest(`${base}/services`, { schema: serviceListSchema, signal }),
  });
  const add = useMutation({
    mutationFn: (values: Record<string, string>) =>
      apiRequest(`${base}/leads`, {
        method: 'POST',
        body: {
          name: values.name,
          phone: values.phone ?? '',
          email: values.email ?? '',
          source: values.source,
          serviceId: values.serviceId ? values.serviceId : null,
          postalCode: values.postalCode ?? '',
          message: values.message ?? '',
          referredBy: values.referredBy ?? '',
          consent: values.consent === 'on',
        },
        schema: leadDetailSchema,
      }),
    onSuccess: async (detail) => {
      await queryClient.invalidateQueries({ queryKey: key('leads') });
      void navigate(`/t/${membership.tenantId}/leads/${detail.lead.id}`);
    },
  });

  if (!allowed) return <NoAccess />;

  const applyFilters = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    const next = new URLSearchParams();
    for (const name of FILTERS) {
      const value = (values[name] ?? '').trim();
      if (value) next.set(name, value);
    }
    setParams(next);
  };
  const submitLead = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    add.mutate(formValues(event.currentTarget));
  };
  const items = leads.data?.pages.flatMap((page) => page.items) ?? [];
  const addErrors = fieldErrors(add.error);
  const link = (path: string) => `/t/${membership.tenantId}/${path}`;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Leads"
        description="Everyone who has asked the business for work."
        actions={
          canWrite ? (
            <Button variant="primary" onClick={() => setAdding((open) => !open)}>
              {adding ? 'Close' : 'Add a lead'}
            </Button>
          ) : undefined
        }
      />

      {counts.data && counts.data.pendingDuplicates > 0 && can(membership, 'contacts:read') ? (
        <Alert tone="warning" title="Possible duplicate customers">
          <p>
            {counts.data.pendingDuplicates === 1
              ? '1 pair of customers may be the same person.'
              : `${counts.data.pendingDuplicates} pairs of customers may be the same person.`}{' '}
            <Link className="qr-link" to={link('duplicates')}>
              Review duplicates
            </Link>
          </p>
        </Alert>
      ) : null}

      {adding && canWrite ? (
        <Card title="Add a lead">
          <form className="qr-form" onSubmit={submitLead} noValidate>
            {add.isError ? <Alert tone="danger">{errorMessage(add.error)}</Alert> : null}
            <div className="qr-grid-2">
              <TextField label="Customer name" name="name" required error={addErrors.name} />
              <SelectField
                label="How they got in touch"
                name="source"
                defaultValue="phone"
                options={MANUAL_LEAD_SOURCES.map((value) => ({
                  value,
                  label: LEAD_SOURCE_LABELS[value],
                }))}
              />
              <TextField
                label="Phone"
                name="phone"
                type="tel"
                hint="A phone number or an email address is needed."
                error={addErrors.phone}
              />
              <TextField label="Email" name="email" type="email" error={addErrors.email} />
              {services.data && services.data.items.length > 0 ? (
                <SelectField
                  label="Service"
                  name="serviceId"
                  defaultValue=""
                  options={[
                    { value: '', label: 'Not chosen' },
                    ...services.data.items
                      .filter((service) => service.active)
                      .map((service) => ({ value: service.id, label: service.name })),
                  ]}
                />
              ) : null}
              <TextField label="Postal code" name="postalCode" error={addErrors.postalCode} />
              <TextField label="Referred by" name="referredBy" error={addErrors.referredBy} />
            </div>
            <TextAreaField label="What they need" name="message" rows={3} maxLength={2000} />
            <CheckboxField
              label="The customer agreed to be contacted about this request"
              name="consent"
            />
            <div>
              <Button type="submit" variant="primary" loading={add.isPending}>
                Save lead
              </Button>
            </div>
          </form>
        </Card>
      ) : null}

      <Card title="Find leads">
        <form
          className="qr-form"
          onSubmit={applyFilters}
          key={queryString}
          role="search"
          aria-label="Find leads"
        >
          <div className="qr-grid-2">
            <TextField
              label="Search"
              name="q"
              type="search"
              defaultValue={filters.q ?? ''}
              hint="Name, phone number or email."
            />
            <SelectField
              label="Status"
              name="status"
              defaultValue={filters.status ?? ''}
              options={[
                { value: '', label: 'Any status' },
                ...LEAD_STATUSES.map((value) => ({
                  value,
                  label: counts.data
                    ? `${LEAD_STATUS_LABELS[value]} (${counts.data.byStatus[value] ?? 0})`
                    : LEAD_STATUS_LABELS[value],
                })),
              ]}
            />
            <SelectField
              label="Source"
              name="source"
              defaultValue={filters.source ?? ''}
              options={[
                { value: '', label: 'Any source' },
                ...LEAD_SOURCES.map((value) => ({ value, label: LEAD_SOURCE_LABELS[value] })),
              ]}
            />
            <SelectField
              label="Assigned to"
              name="assigned"
              defaultValue={filters.assigned ?? ''}
              options={[
                { value: '', label: 'Anyone' },
                { value: 'me', label: 'Me' },
                { value: 'unassigned', label: 'Nobody yet' },
              ]}
            />
          </div>
          <div className="qr-row">
            <Button type="submit">Apply</Button>
            {queryString ? (
              <Button variant="ghost" onClick={() => setParams(new URLSearchParams())}>
                Clear filters
              </Button>
            ) : null}
          </div>
        </form>
      </Card>

      <Card title="Leads">
        {leads.isPending ? (
          <LoadingState label="Loading leads" />
        ) : leads.isError ? (
          <ErrorState
            title="Leads could not be loaded"
            action={<Button onClick={() => void leads.refetch()}>Try again</Button>}
          />
        ) : items.length === 0 ? (
          queryString ? (
            <EmptyState title="No leads match" description="Try different filters." />
          ) : (
            <EmptyState
              title="No leads yet"
              description="Leads appear here when customers use your request form or when you add one."
            />
          )
        ) : (
          <div className="qr-stack">
            <Table
              caption="Leads"
              columns={['Customer', 'Service', 'Source', 'Status', 'Assigned to', 'Received']}
            >
              {items.map((lead) => (
                <tr key={lead.id}>
                  <td>
                    <Link className="qr-link" to={link(`leads/${lead.id}`)}>
                      {lead.contactName}
                    </Link>{' '}
                    {lead.isTest ? <Badge>Test</Badge> : null}
                  </td>
                  <td>{lead.serviceName ?? ''}</td>
                  <td>{LEAD_SOURCE_LABELS[lead.source]}</td>
                  <td>
                    <StatusBadge status={lead.status} />
                  </td>
                  <td>{lead.assignedName ?? 'Nobody yet'}</td>
                  <td>{formatDateTime(lead.createdAt)}</td>
                </tr>
              ))}
            </Table>
            {leads.hasNextPage ? (
              <div>
                <Button
                  loading={leads.isFetchingNextPage}
                  onClick={() => void leads.fetchNextPage()}
                >
                  Show more
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </Card>
    </div>
  );
}
