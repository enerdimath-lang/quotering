import { imageAnalysisSchema, quoteLineInputSchema, quoteTotals } from '@quotering/shared';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DEMO_SCENARIOS } from '../src/pages/demo/scenarios';
import { accessibilityViolations, renderApp } from './render';

/** The sandbox must work for someone with no account, so any request at all is a failure. */
const refuseEveryRequest = () =>
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('The sandbox made a request');
  });

describe('the sandbox at /demo', () => {
  it('opens without an account and without calling the API', async () => {
    const fetchSpy = refuseEveryRequest();
    const { container } = renderApp('/demo');

    expect(
      await screen.findByText('Sandbox Demo Mode — Connect your local number to go live'),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'Watch a missed call become an accepted quote',
    );
    const jobs = within(screen.getByRole('group', { name: 'Choose a job' }));
    expect(jobs.getAllByRole('radio')).toHaveLength(3);
    expect(jobs.getByRole('radio', { name: /Storm-damaged roof leak/ })).toBeChecked();
    expect(jobs.getByRole('radio', { name: /AC not cooling diagnostic/ })).toBeInTheDocument();
    expect(jobs.getByRole('radio', { name: /Burst pipe emergency/ })).toBeInTheDocument();
    // Nothing of the walk-through shows before the button is pressed.
    expect(screen.queryByText(/A call you could not answer/)).not.toBeInTheDocument();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('walks one missed call through to a quote the customer accepts', async () => {
    const fetchSpy = refuseEveryRequest();
    const user = userEvent.setup();
    const { container } = renderApp('/demo');
    const roof = DEMO_SCENARIOS[0]!;

    await user.click(
      await screen.findByRole('button', { name: 'Simulate missed call + photo upload' }),
    );

    const customerPage = await screen.findByRole('heading', {
      name: '7. What the customer sees on their phone',
    });
    expect(customerPage).toBeInTheDocument();
    expect(screen.getByText(/Sorry we missed your call/)).toHaveTextContent(roof.business);
    expect(screen.getByText(roof.customerMessage)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: roof.photoCaption })).toBeInTheDocument();
    expect(screen.getByText(roof.reading.summary)).toBeInTheDocument();
    expect(screen.getByText(/your quote is ready/)).toBeInTheDocument();

    // The quote holds the chosen pricebook lines and no others.
    const lines = within(screen.getByRole('table', { name: 'Lines on this quote' }));
    expect(lines.getAllByRole('row')).toHaveLength(1 + 4);
    expect(lines.getByRole('row', { name: /Shingle replacement.*1\.5.*\$425\.00.*\$637\.50/ }));
    expect(lines.queryByText('Full roof replacement survey')).not.toBeInTheDocument();
    expect(screen.getByText('$1,297.50')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Accept quote' }));
    expect(screen.getByText('Quote accepted')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept quote' })).not.toBeInTheDocument();
    // Offered twice: in the banner and after the last step.
    const signUp = screen.getAllByRole('link', { name: 'Create an account' });
    expect(signUp).toHaveLength(2);
    for (const link of signUp) expect(link).toHaveAttribute('href', '/register');

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await accessibilityViolations(container)).toEqual([]);
  });

  it('starts over when another job is chosen', async () => {
    refuseEveryRequest();
    const user = userEvent.setup();
    renderApp('/demo');

    await user.click(
      await screen.findByRole('button', { name: 'Simulate missed call + photo upload' }),
    );
    await screen.findByRole('button', { name: 'Decline' });
    await user.click(screen.getByRole('radio', { name: /Burst pipe emergency/ }));

    expect(screen.queryByText(/A call you could not answer/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Simulate missed call + photo upload' }));
    await user.click(await screen.findByRole('button', { name: 'Decline' }));
    expect(screen.getByText('Quote declined')).toBeInTheDocument();
    expect(screen.getAllByText(/Brightwater Plumbing/).length).toBeGreaterThan(0);
  });
});

describe('the sandbox’s sample data', () => {
  it.each(DEMO_SCENARIOS)('$title obeys the rules real data obeys', (scenario) => {
    // A reading with a diagnosis, a cause or a price in it would be refused here, as in the product.
    expect(imageAnalysisSchema.safeParse(scenario.reading).success).toBe(true);
    expect(JSON.stringify(scenario.reading)).not.toMatch(/\$|\bcost|\bprice/i);

    const onQuote = scenario.pricebook.filter((item) => item.onQuote);
    expect(onQuote.length).toBeGreaterThan(0);
    expect(onQuote.length).toBeLessThan(scenario.pricebook.length);
    for (const { onQuote: _onQuote, ...line } of scenario.pricebook) {
      expect(quoteLineInputSchema.safeParse(line).success).toBe(true);
    }
    const totals = quoteTotals(onQuote, scenario.taxRateBps);
    expect(totals.totalCents).toBe(totals.subtotalCents + totals.taxCents);
    expect(Number.isInteger(totals.totalCents)).toBe(true);
    // Invented numbers only: 555-01xx is reserved for fiction.
    expect(scenario.customerNumber).toMatch(/^\(555\) 010-01\d\d$/);
    expect(scenario.businessNumber).toMatch(/^\(555\) 010-01\d\d$/);
  });
});
