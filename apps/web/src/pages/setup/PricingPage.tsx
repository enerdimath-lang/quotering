import {
  okResponseSchema,
  PRICE_KIND_LABELS,
  PRICE_KINDS,
  priceItemListSchema,
  priceItemSchema,
  serviceListSchema,
  type PriceItem,
  type PriceKind,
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
import { useRef, useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { amountToText, formatMoney, parseAmount } from '../../lib/money';
import { can, NoAccess } from '../../lib/session';
import { blankToNull, useTenantApi } from '../../lib/tenantApi';

export function describePrice(item: PriceItem, currency: string | null): string {
  const amount = item.amountCents === null ? '' : formatMoney(item.amountCents, currency);
  switch (item.kind) {
    case 'fixed':
      return amount;
    case 'starting_at':
      return `From ${amount}`;
    case 'range':
      return `${amount} to ${formatMoney(item.maxAmountCents ?? 0, currency)}`;
    case 'hourly':
      return `${amount} per hour`;
    case 'per_unit':
      return `${amount} per ${item.unitLabel ?? 'unit'}`;
    case 'quote_required':
      return 'Quote after inspection';
  }
}

export function PricingPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'pricing:read');
  const canEdit = can(membership, 'pricing:write');
  const form = useRef<HTMLFormElement>(null);
  const [editing, setEditing] = useState<PriceItem | null>(null);
  const [kind, setKind] = useState<PriceKind>('fixed');
  const [amountError, setAmountError] = useState<Record<string, string>>({});

  const prices = useQuery({
    queryKey: key('price-items'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/price-items`, { schema: priceItemListSchema, signal }),
  });
  const services = useQuery({
    queryKey: key('services'),
    enabled: allowed && can(membership, 'settings:read'),
    queryFn: ({ signal }) => apiRequest(`${base}/services`, { schema: serviceListSchema, signal }),
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: key('onboarding') });
    return queryClient.invalidateQueries({ queryKey: key('price-items') });
  };
  const add = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      editing
        ? apiRequest(`${base}/price-items/${editing.id}`, {
            method: 'PUT',
            body: { ...body, active: editing.active },
            schema: priceItemSchema,
          })
        : apiRequest(`${base}/price-items`, { method: 'POST', body, schema: priceItemSchema }),
    onSuccess: () => {
      form.current?.reset();
      setEditing(null);
      setKind('fixed');
      return refresh();
    },
  });
  const edit = (item: PriceItem | null) => {
    add.reset();
    setAmountError({});
    setEditing(item);
    setKind(item?.kind ?? 'fixed');
  };
  const remove = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/price-items/${id}`, { method: 'DELETE', schema: okResponseSchema }),
    onSuccess: () => edit(null),
    onSettled: refresh,
  });

  if (!allowed) return <NoAccess />;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    const problems: Record<string, string> = {};
    const amount = (field: string, wanted: boolean): number | null => {
      if (!wanted) return null;
      const cents = parseAmount(values[field] ?? '');
      if (cents === null) problems[field] = 'Enter an amount such as 149 or 149.50';
      return cents;
    };
    const body = {
      name: values.name,
      kind,
      serviceId: blankToNull(values.serviceId),
      amountCents: amount('amount', kind !== 'quote_required'),
      maxAmountCents: amount('maxAmount', kind === 'range'),
      unitLabel: kind === 'per_unit' ? blankToNull(values.unitLabel) : null,
      taxable: values.taxable === 'on',
    };
    setAmountError(problems);
    if (Object.keys(problems).length === 0) add.mutate(body);
  };
  const errors = fieldErrors(add.error);
  const currency = prices.data?.currency ?? null;
  const serviceName = (id: string | null) =>
    services.data?.items.find((service) => service.id === id)?.name ?? '';

  return (
    <div className="qr-stack">
      <PageHeader
        title="Pricebook"
        description="The prices QuoteRing may use. Estimates are always calculated from this list, never guessed."
      />
      <Card title="Prices">
        {remove.isError ? <Alert tone="danger">{errorMessage(remove.error)}</Alert> : null}
        {prices.isPending ? (
          <LoadingState label="Loading prices" />
        ) : prices.isError ? (
          <ErrorState
            title="Prices could not be loaded"
            action={<Button onClick={() => void prices.refetch()}>Try again</Button>}
          />
        ) : prices.data.items.length === 0 ? (
          <EmptyState title="No prices yet" description="Add your first price below." />
        ) : (
          <Table caption="Prices" columns={['Name', 'Service', 'Price', 'Tax', 'Actions']}>
            {prices.data.items.map((item) => (
              <tr key={item.id}>
                <td>
                  {item.name} {item.active ? null : <Badge>Not in use</Badge>}
                </td>
                <td>{serviceName(item.serviceId)}</td>
                <td>{describePrice(item, currency)}</td>
                <td>{item.taxable ? 'Taxable' : 'Not taxable'}</td>
                <td>
                  {canEdit ? (
                    <span className="qr-row">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Change ${item.name}`}
                        onClick={() => edit(item)}
                      >
                        Change
                      </Button>
                      <ConfirmButton
                        label={`Remove ${item.name}`}
                        question={`Remove ${item.name}?`}
                        confirmLabel="Remove"
                        loading={remove.isPending && remove.variables === item.id}
                        onConfirm={() => remove.mutate(item.id)}
                      >
                        Remove
                      </ConfirmButton>
                    </span>
                  ) : (
                    <span className="qr-muted">None</span>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      {canEdit ? (
        <Card title={editing ? `Change ${editing.name}` : 'Add a price'}>
          {prices.data && currency === null ? (
            <Alert>Choose a currency in Business details before adding prices.</Alert>
          ) : (
            <form
              key={editing?.id ?? 'new'}
              ref={form}
              className="qr-form"
              onSubmit={submit}
              noValidate
            >
              {editing ? (
                <p className="qr-muted">Quotes already written keep the price they have.</p>
              ) : null}
              {add.isError ? <Alert tone="danger">{errorMessage(add.error)}</Alert> : null}
              <div className="qr-grid-2">
                <TextField
                  label="Name"
                  name="name"
                  defaultValue={editing?.name ?? ''}
                  autoFocus={editing !== null}
                  required
                  error={errors.name}
                />
                <SelectField
                  label="Kind of price"
                  value={kind}
                  onChange={(event) => setKind(event.target.value as PriceKind)}
                  options={PRICE_KINDS.map((value) => ({ value, label: PRICE_KIND_LABELS[value] }))}
                />
                {kind !== 'quote_required' ? (
                  <TextField
                    label={
                      kind === 'range'
                        ? `Lowest amount${currency ? ` (${currency})` : ''}`
                        : `Amount${currency ? ` (${currency})` : ''}`
                    }
                    name="amount"
                    defaultValue={
                      editing?.amountCents == null ? '' : amountToText(editing.amountCents)
                    }
                    inputMode="decimal"
                    required
                    error={amountError.amount ?? errors.amountCents}
                  />
                ) : null}
                {kind === 'range' ? (
                  <TextField
                    label={`Highest amount${currency ? ` (${currency})` : ''}`}
                    name="maxAmount"
                    defaultValue={
                      editing?.maxAmountCents == null ? '' : amountToText(editing.maxAmountCents)
                    }
                    inputMode="decimal"
                    required
                    error={amountError.maxAmount ?? errors.maxAmountCents}
                  />
                ) : null}
                {kind === 'per_unit' ? (
                  <TextField
                    label="One unit is"
                    name="unitLabel"
                    defaultValue={editing?.unitLabel ?? ''}
                    hint="For example: window, square foot."
                    required
                    error={errors.unitLabel}
                  />
                ) : null}
                {services.data && services.data.items.length > 0 ? (
                  <SelectField
                    label="Service"
                    name="serviceId"
                    defaultValue={editing?.serviceId ?? ''}
                    hint="Optional. Leave as general for fees that apply to any job."
                    options={[
                      { value: '', label: 'General' },
                      ...services.data.items.map((service) => ({
                        value: service.id,
                        label: service.name,
                      })),
                    ]}
                    error={errors.serviceId}
                  />
                ) : null}
              </div>
              <CheckboxField
                label="Taxable"
                name="taxable"
                defaultChecked={editing?.taxable ?? true}
              />
              <div className="qr-row">
                <Button type="submit" variant="primary" loading={add.isPending}>
                  {editing ? 'Save price' : 'Add price'}
                </Button>
                {editing ? (
                  <Button variant="ghost" onClick={() => edit(null)}>
                    Cancel
                  </Button>
                ) : null}
              </div>
            </form>
          )}
        </Card>
      ) : null}
    </div>
  );
}
