import {
  COMPLEXITY_LABELS,
  COMPLEXITY_LEVELS,
  ESTIMATE_REASON_LABELS,
  estimateSchema,
  PRICE_KIND_LABELS,
  type Estimate,
  type PriceItem,
  type QuoteLineInput,
} from '@quotering/shared';
import { Alert, Button, Card, CheckboxField, SelectField, Table, TextField } from '@quotering/ui';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, formValues } from '../../lib/forms';
import { amountToText, formatMoney, parseAmount } from '../../lib/money';

export interface LineRow {
  key: number;
  description: string;
  quantity: string;
  amount: string;
  taxable: boolean;
}

let nextKey = 1;
export const emptyRow = (): LineRow => ({
  key: (nextKey += 1),
  description: '',
  quantity: '1',
  amount: '',
  taxable: true,
});
export const rowsFrom = (
  lines: ReadonlyArray<{
    description: string;
    quantity: number;
    unitAmountCents: number;
    taxable: boolean;
  }>,
): LineRow[] =>
  lines.map((line) => ({
    key: (nextKey += 1),
    description: line.description,
    quantity: String(line.quantity),
    amount: amountToText(line.unitAmountCents),
    taxable: line.taxable,
  }));

/** The lines as the API takes them, or a sentence saying which line is not ready. */
export function toLines(rows: LineRow[]): { lines: QuoteLineInput[] } | { problem: string } {
  const filled = rows.filter((row) => row.description.trim() !== '' || row.amount.trim() !== '');
  if (filled.length === 0) return { problem: 'Add at least one line.' };
  const lines: QuoteLineInput[] = [];
  for (const [index, row] of filled.entries()) {
    const amount = parseAmount(row.amount);
    const quantity = Number(row.quantity);
    if (row.description.trim().length < 2) {
      return { problem: `Line ${index + 1}: describe the work.` };
    }
    if (amount === null) {
      return {
        problem: `Line ${index + 1}: write the price as a plain number, like 120 or 120.50.`,
      };
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return { problem: `Line ${index + 1}: use a quantity above zero.` };
    }
    lines.push({
      description: row.description.trim(),
      quantity,
      unitAmountCents: amount,
      taxable: row.taxable,
    });
  }
  return { lines };
}

/** The lines of a quote, as editable rows. */
export function LinesEditor({
  rows,
  onChange,
  priceItems,
}: {
  rows: LineRow[];
  onChange: (rows: LineRow[]) => void;
  priceItems: PriceItem[];
}) {
  const set = (key: number, change: Partial<LineRow>) =>
    onChange(rows.map((row) => (row.key === key ? { ...row, ...change } : row)));
  const priced = priceItems.filter((item) => item.active && item.amountCents !== null);

  return (
    <div className="qr-stack">
      {rows.map((row, index) => (
        <fieldset className="qr-fieldset" key={row.key}>
          <legend>Line {index + 1}</legend>
          <div className="qr-grid-2">
            <TextField
              label="Work or item"
              value={row.description}
              maxLength={200}
              onChange={(event) => set(row.key, { description: event.target.value })}
            />
            <TextField
              label="Quantity"
              inputMode="decimal"
              value={row.quantity}
              onChange={(event) => set(row.key, { quantity: event.target.value })}
            />
            <TextField
              label="Price each"
              inputMode="decimal"
              value={row.amount}
              onChange={(event) => set(row.key, { amount: event.target.value })}
            />
            <CheckboxField
              label="Taxed"
              checked={row.taxable}
              onChange={(event) => set(row.key, { taxable: event.target.checked })}
            />
          </div>
          {rows.length > 1 ? (
            <div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onChange(rows.filter((other) => other.key !== row.key))}
              >
                Remove line {index + 1}
              </Button>
            </div>
          ) : null}
        </fieldset>
      ))}
      <div className="qr-row">
        <Button onClick={() => onChange([...rows, emptyRow()])}>Add a line</Button>
      </div>
      {priced.length > 0 ? (
        <SelectField
          label="Add a line from the pricebook"
          value=""
          onChange={(event) => {
            const item = priced.find((candidate) => candidate.id === event.target.value);
            if (!item || item.amountCents === null) return;
            const line: LineRow = {
              ...emptyRow(),
              description: item.name,
              amount: amountToText(item.amountCents),
              taxable: item.taxable,
            };
            // An untouched empty first line is replaced, not kept above the new one.
            const only = rows.length === 1 ? rows[0] : undefined;
            const untouched = only && only.description === '' && only.amount === '';
            onChange(untouched ? [line] : [...rows, line]);
          }}
          options={[
            { value: '', label: 'Choose a price' },
            ...priced.map((item) => ({
              value: item.id,
              label: `${item.name} (${PRICE_KIND_LABELS[item.kind]})`,
            })),
          ]}
        />
      ) : null}
    </div>
  );
}

const moneyRange = (low: number | null, high: number | null, currency: string | null) => {
  if (low === null || high === null) return '';
  return low === high
    ? formatMoney(low, currency)
    : `${formatMoney(low, currency)} to ${formatMoney(high, currency)}`;
};

/** What an estimate came to. Always labelled as indicative. */
export function EstimateResult({ estimate }: { estimate: Estimate }) {
  if (estimate.outcome === 'needs_inspection') {
    return (
      <Alert tone="warning" title="No price yet: this job needs an inspection">
        <ul>
          {estimate.reasons.map((reason) => (
            <li key={reason}>{ESTIMATE_REASON_LABELS[reason]}</li>
          ))}
        </ul>
      </Alert>
    );
  }
  return (
    <div className="qr-stack">
      <p>
        <strong>
          {moneyRange(estimate.totalLowCents, estimate.totalHighCents, estimate.currency)}
        </strong>{' '}
        including tax
        {estimate.zone ? `, ${estimate.zone} zone` : ''}
        {estimate.minimumApplied ? ', lifted to the minimum charge' : ''}.
      </p>
      <Table caption="How the estimate is made up" columns={['Part', 'Amount']}>
        {estimate.breakdown.map((part) => (
          <tr key={part.label}>
            <td>{part.label}</td>
            <td>{moneyRange(part.lowCents, part.highCents, estimate.currency)}</td>
          </tr>
        ))}
        <tr>
          <td>Tax</td>
          <td>{moneyRange(estimate.taxLowCents, estimate.taxHighCents, estimate.currency)}</td>
        </tr>
      </Table>
      <p className="qr-muted">
        {estimate.notice} Worked out with pricing rules version {estimate.rulesVersion}.
      </p>
    </div>
  );
}

/** Works out an indicative range for a lead from pricebook items and the pricing rules. */
export function EstimateCard({
  base,
  leadId,
  priceItems,
  onEstimate,
}: {
  base: string;
  leadId: string;
  priceItems: PriceItem[];
  onEstimate?: (estimate: Estimate) => void;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const active = priceItems.filter((item) => item.active);
  const estimate = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiRequest(`${base}/estimates`, { method: 'POST', body, schema: estimateSchema }),
    onSuccess: (data) => onEstimate?.(data),
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = formValues(event.currentTarget);
    const lines: Array<{ priceItemId: string; quantity: number }> = [];
    for (const item of active) {
      const text = (values[`quantity-${item.id}`] ?? '').trim();
      if (text === '' || text === '0') continue;
      const quantity = Number(text);
      if (!Number.isFinite(quantity) || quantity < 0) {
        setProblem(`Use a number for the quantity of "${item.name}".`);
        return;
      }
      lines.push({ priceItemId: item.id, quantity });
    }
    const materials = parseAmount(values.materials || '0');
    if (materials === null) {
      setProblem('Write materials as a plain number, like 40 or 40.50.');
      return;
    }
    setProblem(null);
    estimate.mutate({
      leadId,
      lines,
      laborMinutes: Math.round(Number(values.laborHours || 0) * 60),
      materialsCents: materials,
      complexity: values.complexity,
      isEmergency: values.isEmergency === 'on',
      ignoreMissingAnswers: values.ignoreMissingAnswers === 'on',
    });
  };

  return (
    <Card title="Indicative estimate">
      <form className="qr-form" onSubmit={submit} noValidate>
        {problem ? <Alert tone="danger">{problem}</Alert> : null}
        {estimate.isError ? <Alert tone="danger">{errorMessage(estimate.error)}</Alert> : null}
        {active.length === 0 ? (
          <p className="qr-muted">
            The pricebook is empty. Add prices under Pricebook to estimate from them.
          </p>
        ) : (
          <fieldset className="qr-fieldset">
            <legend>How many of each</legend>
            <div className="qr-grid-2">
              {active.map((item) => (
                <TextField
                  key={item.id}
                  label={`${item.name} (${PRICE_KIND_LABELS[item.kind]})`}
                  name={`quantity-${item.id}`}
                  inputMode="decimal"
                  defaultValue=""
                  placeholder="0"
                />
              ))}
            </div>
          </fieldset>
        )}
        <div className="qr-grid-2">
          <TextField
            label="Labour (hours)"
            name="laborHours"
            type="number"
            min={0}
            step="0.25"
            defaultValue={0}
            hint="Charged at the labour rate in your pricing rules."
          />
          <TextField label="Materials" name="materials" inputMode="decimal" defaultValue="" />
          <SelectField
            label="How hard is the job"
            name="complexity"
            defaultValue="standard"
            options={COMPLEXITY_LEVELS.map((level) => ({
              value: level,
              label: COMPLEXITY_LABELS[level],
            }))}
          />
        </div>
        <CheckboxField label="Emergency call-out" name="isEmergency" />
        <CheckboxField
          label="Estimate even if intake questions are unanswered"
          name="ignoreMissingAnswers"
          hint="Tick this only if you know the job well enough to price it."
        />
        <div>
          <Button type="submit" loading={estimate.isPending}>
            Work out the estimate
          </Button>
        </div>
      </form>
      {estimate.data ? (
        <div role="status">
          <EstimateResult estimate={estimate.data} />
        </div>
      ) : null}
    </Card>
  );
}
