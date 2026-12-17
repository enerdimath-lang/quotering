import {
  pricingRulesHistorySchema,
  pricingRulesVersionSchema,
  type PricingRulesVersion,
} from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  TextAreaField,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { formatDateTime } from '../../lib/format';
import { amountToText, parseAmount } from '../../lib/money';
import { can, NoAccess } from '../../lib/session';
import { useTenantApi } from '../../lib/tenantApi';

type Rules = PricingRulesVersion['rules'];

/** Zones as text, one per line: `Name | 100, 101 | 10`. */
export const zonesToText = (zones: Rules['zones']): string =>
  zones
    .map((zone) => `${zone.name} | ${zone.prefixes.join(', ')} | ${zone.adjustmentPercent}`)
    .join('\n');

/** The zones typed in the box, or the line that could not be read. */
export function parseZones(text: string): { zones: Rules['zones'] } | { badLine: string } {
  const zones: Rules['zones'] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const parts = line.split('|').map((part) => part.trim());
    const percent = Number(parts[2]);
    if (parts.length !== 3 || !parts[0] || !parts[1] || !Number.isInteger(percent)) {
      return { badLine: line };
    }
    zones.push({
      name: parts[0],
      prefixes: parts[1]
        .split(',')
        .map((prefix) => prefix.trim())
        .filter((prefix) => prefix !== ''),
      adjustmentPercent: percent,
    });
  }
  return { zones };
}

const optionalAmount = (text: string | undefined): number | null | undefined => {
  if ((text ?? '').trim() === '') return null;
  return parseAmount(text ?? '') ?? undefined;
};

/** The rules every estimate and quote is worked out from. Each save is kept as a version. */
export function PricingRulesPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'pricing:read');
  const canEdit = can(membership, 'pricing:write');
  const [problem, setProblem] = useState<string | null>(null);

  const current = useQuery({
    queryKey: key('pricing-rules'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/pricing-rules`, { schema: pricingRulesVersionSchema, signal }),
  });
  const history = useQuery({
    queryKey: key('pricing-rules', 'versions'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/pricing-rules/versions`, { schema: pricingRulesHistorySchema, signal }),
  });
  const save = useMutation({
    mutationFn: (body: Rules) =>
      apiRequest(`${base}/pricing-rules`, {
        method: 'PUT',
        body,
        schema: pricingRulesVersionSchema,
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(key('pricing-rules'), data);
      return queryClient.invalidateQueries({ queryKey: key('pricing-rules', 'versions') });
    },
  });

  if (!allowed) return <NoAccess />;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    const labour = optionalAmount(values.laborRate);
    const callout = parseAmount(values.calloutFee ?? '');
    const minimum = parseAmount(values.minimumCharge ?? '');
    const threshold = optionalAmount(values.approvalThreshold);
    const zones = parseZones(values.zones ?? '');
    const taxPercent = Number(values.taxPercent);
    if (labour === undefined || callout === null || minimum === null || threshold === undefined) {
      setProblem('Write amounts as plain numbers, for example 95 or 95.50.');
      return;
    }
    if ('badLine' in zones) {
      setProblem(`This zone line could not be read: "${zones.badLine}"`);
      return;
    }
    if (!Number.isFinite(taxPercent) || taxPercent < 0) {
      setProblem('Write the tax rate as a number, for example 8.25.');
      return;
    }
    setProblem(null);
    const followUp = (values.followUpAfterDays ?? '').trim();
    save.mutate({
      laborRateCents: labour,
      calloutFeeCents: callout,
      minimumChargeCents: minimum,
      complexityPercent: {
        simple: Number(values.simplePercent),
        standard: Number(values.standardPercent),
        complex: Number(values.complexPercent),
      },
      zones: zones.zones,
      unknownZone: values.unknownZone === 'needs_inspection' ? 'needs_inspection' : 'base',
      emergencyPercent: Number(values.emergencyPercent),
      taxRateBps: Math.round(taxPercent * 100),
      startingAtSpreadPercent: Number(values.spreadPercent),
      approvalThresholdCents: threshold,
      quoteValidDays: Number(values.quoteValidDays),
      followUpAfterDays: followUp === '' ? null : Number(followUp),
    });
  };
  const errors = fieldErrors(save.error);

  return (
    <div className="qr-stack">
      <PageHeader
        title="Pricing rules"
        description="How estimates and quotes are worked out. The same inputs always give the same price."
      />
      {current.isPending ? (
        <LoadingState label="Loading pricing rules" />
      ) : current.isError ? (
        <ErrorState
          title="Pricing rules could not be loaded"
          action={<Button onClick={() => void current.refetch()}>Try again</Button>}
        />
      ) : (
        <Card title="Rules">
          <form
            className="qr-form"
            onSubmit={submit}
            noValidate
            // A saved version replaces the form's starting values.
            key={current.data.version}
          >
            {problem ? <Alert tone="danger">{problem}</Alert> : null}
            {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
            {save.isSuccess && !problem ? <Alert tone="success">Saved.</Alert> : null}
            <p className="qr-muted">
              {current.data.version === 0
                ? 'No rules saved yet. These are the starting values.'
                : `Version ${current.data.version}${
                    current.data.savedAt ? `, saved ${formatDateTime(current.data.savedAt)}` : ''
                  }${current.data.savedByName ? ` by ${current.data.savedByName}` : ''}.`}{' '}
              Amounts are in {current.data.currency ?? 'your currency'}.
            </p>
            <fieldset className="qr-fieldset" disabled={!canEdit}>
              <div className="qr-grid-2">
                <TextField
                  label="Labour rate per hour"
                  name="laborRate"
                  inputMode="decimal"
                  defaultValue={
                    current.data.rules.laborRateCents === null
                      ? ''
                      : amountToText(current.data.rules.laborRateCents)
                  }
                  hint="Leave empty if labour is already in your prices."
                  error={errors.laborRateCents}
                />
                <TextField
                  label="Call-out fee"
                  name="calloutFee"
                  inputMode="decimal"
                  defaultValue={amountToText(current.data.rules.calloutFeeCents)}
                  error={errors.calloutFeeCents}
                />
                <TextField
                  label="Minimum charge"
                  name="minimumCharge"
                  inputMode="decimal"
                  defaultValue={amountToText(current.data.rules.minimumChargeCents)}
                  hint="A smaller job is lifted to this amount."
                  error={errors.minimumChargeCents}
                />
                <TextField
                  label="Tax rate (%)"
                  name="taxPercent"
                  inputMode="decimal"
                  defaultValue={current.data.rules.taxRateBps / 100}
                  error={errors.taxRateBps}
                />
                <TextField
                  label="Simple job (% of the price)"
                  name="simplePercent"
                  type="number"
                  min={50}
                  max={400}
                  defaultValue={current.data.rules.complexityPercent.simple}
                />
                <TextField
                  label="Standard job (% of the price)"
                  name="standardPercent"
                  type="number"
                  min={50}
                  max={400}
                  defaultValue={current.data.rules.complexityPercent.standard}
                />
                <TextField
                  label="Complex job (% of the price)"
                  name="complexPercent"
                  type="number"
                  min={50}
                  max={400}
                  defaultValue={current.data.rules.complexityPercent.complex}
                  error={errors.complexityPercent}
                />
                <TextField
                  label="Extra for an emergency (%)"
                  name="emergencyPercent"
                  type="number"
                  min={0}
                  defaultValue={current.data.rules.emergencyPercent}
                  error={errors.emergencyPercent}
                />
                <TextField
                  label={'Range above a "starting at" price (%)'}
                  name="spreadPercent"
                  type="number"
                  min={0}
                  defaultValue={current.data.rules.startingAtSpreadPercent}
                  error={errors.startingAtSpreadPercent}
                />
                <TextField
                  label="Quotes above this total need approval"
                  name="approvalThreshold"
                  inputMode="decimal"
                  defaultValue={
                    current.data.rules.approvalThresholdCents === null
                      ? ''
                      : amountToText(current.data.rules.approvalThresholdCents)
                  }
                  hint="Leave empty to send any quote without approval."
                  error={errors.approvalThresholdCents}
                />
                <TextField
                  label="A quote stays open for (days)"
                  name="quoteValidDays"
                  type="number"
                  min={1}
                  defaultValue={current.data.rules.quoteValidDays}
                  error={errors.quoteValidDays}
                />
                <TextField
                  label="Remind the customer after (days)"
                  name="followUpAfterDays"
                  type="number"
                  min={1}
                  defaultValue={current.data.rules.followUpAfterDays ?? ''}
                  hint="One reminder by text, only if the customer agreed to texts. Leave empty for none."
                  error={errors.followUpAfterDays}
                />
              </div>
              <TextAreaField
                label="Pricing zones"
                name="zones"
                rows={4}
                defaultValue={zonesToText(current.data.rules.zones)}
                hint="One zone per line: name | starts of postal codes | adjustment in percent. For example: City centre | 100, 101 | 10"
                error={errors.zones}
              />
              <SelectField
                label="A postal code outside every zone"
                name="unknownZone"
                defaultValue={current.data.rules.unknownZone}
                options={[
                  { value: 'base', label: 'Gets the normal price' },
                  { value: 'needs_inspection', label: 'Needs an inspection before a price' },
                ]}
              />
            </fieldset>
            {canEdit ? (
              <div>
                <Button type="submit" variant="primary" loading={save.isPending}>
                  Save pricing rules
                </Button>
              </div>
            ) : null}
          </form>
        </Card>
      )}

      <Card title="Earlier versions">
        {history.isPending ? (
          <LoadingState label="Loading versions" />
        ) : history.isError ? (
          <ErrorState title="Versions could not be loaded" />
        ) : history.data.items.length === 0 ? (
          <p className="qr-muted">
            Each save is kept here. Estimates and quotes remember the version they used.
          </p>
        ) : (
          <ul>
            {history.data.items.map((item) => (
              <li key={item.version}>
                Version {item.version}, saved {formatDateTime(item.savedAt)}
                {item.savedByName ? ` by ${item.savedByName}` : ''}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
