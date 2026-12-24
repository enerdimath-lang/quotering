import {
  DEFAULT_MISSED_CALL_TEMPLATE,
  OBSERVATION_KIND_LABELS,
  quoteTotals,
} from '@quotering/shared';
import { Alert, Badge, Button, Card } from '@quotering/ui';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { formatMoney } from '../../lib/money';
import { DemoPhoto } from './DemoPhoto';
import { DEMO_SCENARIOS, type DemoScenario } from './scenarios';

/** How long each step stays on screen before the next appears. Tests do not wait. */
const STEP_MS = import.meta.env.MODE === 'test' ? 0 : 1100;

const STEPS = [
  'Missed call',
  'Text back',
  'Customer replies with a photo',
  'Photo read',
  'Quote built from the pricebook',
  'Quote sent by text',
  'Customer decides',
] as const;
const LAST_STEP = STEPS.length;

type Decision = 'accepted' | 'declined' | null;

/**
 * A sandbox anyone can open without an account. It replays one missed call from start to finish
 * with sample data. It calls no API and stores nothing: the texts are previews, the photo reading
 * is a prepared sample in the shape a real one has, and only the arithmetic is live, done by the
 * same `quoteTotals` the product uses.
 */
export function DemoPage() {
  const [scenarioId, setScenarioId] = useState(DEMO_SCENARIOS[0]!.id);
  const [step, setStep] = useState(0);
  const [decision, setDecision] = useState<Decision>(null);
  const scenario = DEMO_SCENARIOS.find((item) => item.id === scenarioId) ?? DEMO_SCENARIOS[0]!;
  const running = step > 0 && step < LAST_STEP;

  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => setStep((current) => current + 1), STEP_MS);
    return () => clearTimeout(timer);
  }, [running, step]);

  const choose = (id: DemoScenario['id']) => {
    setScenarioId(id);
    setStep(0);
    setDecision(null);
  };
  const start = () => {
    setDecision(null);
    setStep(1);
  };

  const quoteLines = scenario.pricebook.filter((item) => item.onQuote);
  const totals = quoteTotals(quoteLines, scenario.taxRateBps);
  const money = (cents: number) => formatMoney(cents, scenario.currency);
  const quoteLink = `quotering.example/q/${scenario.id}-demo`;

  return (
    <div className="qr-demo">
      <main id="main-content" className="qr-demo__main">
        <Alert tone="info" title="Sandbox Demo Mode — Connect your local number to go live">
          <p className="qr-demo__note">
            Sample data only. No call is placed, no text is sent and nothing is saved.{' '}
            <Link className="qr-link" to="/register">
              Create an account
            </Link>{' '}
            to connect your own number.
          </p>
        </Alert>

        <header>
          <p className="qr-auth__brand qr-demo__brand">QuoteRing</p>
          <h1 className="qr-demo__title">Watch a missed call become an accepted quote</h1>
          <p className="qr-muted">
            Pick a job, press the button, and follow one caller from the call you could not answer
            to the quote they accept on their phone.
          </p>
        </header>

        <fieldset className="qr-fieldset qr-demo__picker">
          <legend>Choose a job</legend>
          {DEMO_SCENARIOS.map((item) => (
            <label key={item.id} className="qr-check">
              <input
                type="radio"
                name="demo-scenario"
                value={item.id}
                checked={item.id === scenario.id}
                onChange={() => choose(item.id)}
              />
              <span>
                {item.title} <span className="qr-muted">({item.trade})</span>
              </span>
            </label>
          ))}
        </fieldset>

        <div className="qr-row">
          <Button variant="primary" loading={running} onClick={start}>
            {step === 0 ? 'Simulate missed call + photo upload' : 'Run it again'}
          </Button>
          <p className="qr-muted" role="status">
            {step === 0
              ? `${STEPS.length} steps, about ten seconds.`
              : `Step ${step} of ${STEPS.length}: ${STEPS[step - 1]}`}
          </p>
        </div>

        {step >= 1 ? (
          <Card title="1. A call you could not answer">
            <p>
              <Badge tone="warning">Missed call</Badge> {scenario.customer},{' '}
              {scenario.customerNumber}
            </p>
            <p className="qr-muted">
              To {scenario.business} on {scenario.businessNumber}. {scenario.moment}.
            </p>
          </Card>
        ) : null}

        {step >= 2 ? (
          <Card title="2. QuoteRing texts them back">
            <ol className="qr-thread" aria-label="Messages, oldest first">
              <li className="qr-thread__item qr-thread__item--out">
                <p className="qr-thread__meta">Text preview, from {scenario.business}</p>
                <p className="qr-thread__body">
                  {DEFAULT_MISSED_CALL_TEMPLATE.replace('{business}', scenario.business)}
                </p>
              </li>
              {step >= 3 ? (
                <li className="qr-thread__item">
                  <p className="qr-thread__meta">{scenario.customer} replies</p>
                  <p className="qr-thread__body">{scenario.customerMessage}</p>
                </li>
              ) : null}
            </ol>
            <p className="qr-muted">
              In a live account this text goes out only after the sending rules pass: the customer
              has not opted out, it is not quiet hours, and the limits are not reached.
            </p>
          </Card>
        ) : null}

        {step >= 3 ? (
          <Card title="3. They send a photo by link">
            <DemoPhoto scenario={scenario.id} caption={scenario.photoCaption} />
          </Card>
        ) : null}

        {step >= 4 ? (
          <Card title="4. The assistant reads the photo">
            <p>{scenario.reading.summary}</p>
            <ul className="qr-demo__list">
              {scenario.reading.observations.map((observation) => (
                <li key={observation.text}>
                  <Badge tone={observation.certainty === 'likely' ? 'info' : 'neutral'}>
                    {observation.certainty === 'likely' ? 'Likely' : 'Possible'}
                  </Badge>{' '}
                  {observation.text}{' '}
                  <span className="qr-muted">({OBSERVATION_KIND_LABELS[observation.kind]})</span>
                </li>
              ))}
            </ul>
            <p className="qr-muted">
              A prepared sample, in the shape a real reading has. It says what can be seen and how
              sure, and never a cause, a repair or a price: those are for you.
            </p>
          </Card>
        ) : null}

        {step >= 5 ? (
          <Card title="5. The office builds the quote from your pricebook">
            <div className="qr-table-wrap">
              <table className="qr-table">
                <caption className="qr-visually-hidden">Lines on this quote</caption>
                <thead>
                  <tr>
                    <th scope="col">Pricebook item</th>
                    <th scope="col">Quantity</th>
                    <th scope="col">Price</th>
                    <th scope="col">Line total</th>
                  </tr>
                </thead>
                <tbody>
                  {totals.lines.map((line) => (
                    <tr key={line.description}>
                      <th scope="row">{line.description}</th>
                      <td>{line.quantity}</td>
                      <td>{money(line.unitAmountCents)}</td>
                      <td>{money(line.totalCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <dl className="qr-facts">
              <dt>Subtotal</dt>
              <dd>{money(totals.subtotalCents)}</dd>
              <dt>Tax ({scenario.taxRateBps / 100}% on taxable lines)</dt>
              <dd>{money(totals.taxCents)}</dd>
              <dt>Total</dt>
              <dd>
                <strong>{money(totals.totalCents)}</strong>
              </dd>
            </dl>
            <p className="qr-muted">
              Worked out here in your browser by the product’s own pricing code, in whole cents. The
              prices are yours, the lines are chosen by a person, and nothing is sent until someone
              presses send.
            </p>
          </Card>
        ) : null}

        {step >= 6 ? (
          <Card title="6. The quote goes out by text">
            <ol className="qr-thread" aria-label="Quote message">
              <li className="qr-thread__item qr-thread__item--out">
                <p className="qr-thread__meta">Text preview, from {scenario.business}</p>
                <p className="qr-thread__body">
                  {scenario.business}: your quote is ready. See it and accept or decline here:{' '}
                  {quoteLink}
                </p>
              </li>
            </ol>
          </Card>
        ) : null}

        {step >= 7 ? (
          <Card title="7. What the customer sees on their phone">
            <div className="qr-demo__phone">
              <p className="qr-demo__phone-title">Quote from {scenario.business}</p>
              <p>For {scenario.customer}</p>
              <p className="qr-demo__total">{money(totals.totalCents)}</p>
              {decision === null ? (
                <div className="qr-row">
                  <Button variant="primary" onClick={() => setDecision('accepted')}>
                    Accept quote
                  </Button>
                  <Button onClick={() => setDecision('declined')}>Decline</Button>
                </div>
              ) : (
                <Alert
                  tone={decision === 'accepted' ? 'success' : 'info'}
                  title={decision === 'accepted' ? 'Quote accepted' : 'Quote declined'}
                >
                  <p className="qr-demo__note">
                    {decision === 'accepted'
                      ? `${scenario.business} sees this at once and can book the visit.`
                      : `${scenario.business} sees this at once and can follow up.`}{' '}
                    A decision can be made once.
                  </p>
                </Alert>
              )}
            </div>
            <p className="qr-muted">
              You are playing the customer here. In a live account this page opens from the link in
              the text, with no sign-in.
            </p>
          </Card>
        ) : null}

        {step >= LAST_STEP ? (
          <Card title="Ready to try it on your own number?">
            <p>
              This was a replay with sample data. With an account you add your services and prices,
              connect your business number, and the same steps run on real calls.
            </p>
            <div className="qr-row">
              <Link className="qr-button qr-button--primary" to="/register">
                Create an account
              </Link>
              <Link className="qr-link" to="/login">
                Sign in
              </Link>
            </div>
          </Card>
        ) : null}
      </main>
    </div>
  );
}
