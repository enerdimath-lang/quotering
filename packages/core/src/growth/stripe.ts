import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stripe, reached with each business's own key, so payments go straight to the business's own
 * Stripe account. QuoteRing creates Checkout pages and reads Stripe's signed notifications; it never
 * sees a card.
 */

export class PaymentError extends Error {
  readonly retryable: boolean;
  constructor(message: string, options: { retryable: boolean }) {
    super(message);
    this.name = 'PaymentError';
    this.retryable = options.retryable;
  }
}

export interface CheckoutInput {
  /** The payment's own id. Sent as the idempotency key, so a retry makes one page. */
  paymentId: string;
  tenantId: string;
  amountCents: number;
  /** ISO 4217, upper case. */
  currency: string;
  description: string;
  successUrl: string;
  cancelUrl: string;
  /** When the page stops accepting payment. Stripe allows 30 minutes to 24 hours. */
  expiresAt: Date;
}

export interface Checkout {
  sessionId: string;
  url: string;
}

const STRIPE_API = 'https://api.stripe.com/v1';

/** Creates a Stripe Checkout page for one amount. */
export async function createStripeCheckout(
  secretKey: string,
  input: CheckoutInput,
  request: typeof fetch = fetch,
): Promise<Checkout> {
  const form = new URLSearchParams({
    mode: 'payment',
    // Cards are confirmed while the customer waits. Bank debits are confirmed days later, by when a
    // second page may have been sent for the same quote.
    'payment_method_types[0]': 'card',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': input.currency.toLowerCase(),
    'line_items[0][price_data][unit_amount]': String(input.amountCents),
    'line_items[0][price_data][product_data][name]': input.description.slice(0, 200),
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
    client_reference_id: input.paymentId,
    'metadata[payment_id]': input.paymentId,
    'metadata[tenant_id]': input.tenantId,
    expires_at: String(Math.floor(input.expiresAt.getTime() / 1000)),
  });
  let response: Response;
  try {
    response = await request(`${STRIPE_API}/checkout/sessions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secretKey}`,
        'content-type': 'application/x-www-form-urlencoded',
        'idempotency-key': `quotering-payment-${input.paymentId}`,
      },
      body: form.toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new PaymentError('Stripe could not be reached', { retryable: true });
  }
  if (!response.ok) {
    // The answer is not passed on: it can describe the account.
    if (response.status === 401 || response.status === 403) {
      throw new PaymentError('Stripe did not accept the key. Check the payment settings.', {
        retryable: false,
      });
    }
    throw new PaymentError(`Stripe refused to create the payment page (${response.status})`, {
      retryable: response.status === 429 || response.status >= 500,
    });
  }
  const body = (await response.json()) as { id?: unknown; url?: unknown };
  if (
    typeof body.id !== 'string' ||
    typeof body.url !== 'string' ||
    !body.url.startsWith('https://')
  ) {
    throw new PaymentError('Stripe returned no payment page', { retryable: true });
  }
  return { sessionId: body.id, url: body.url };
}

/** Closes a payment page, so it can no longer be paid. False when Stripe did not confirm it. */
export async function expireStripeCheckout(
  secretKey: string,
  sessionId: string,
  request: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await request(
      `${STRIPE_API}/checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${secretKey}` },
        signal: AbortSignal.timeout(10_000),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

/** Stripe refuses notifications older than this, and so does QuoteRing. */
export const STRIPE_TOLERANCE_SECONDS = 300;

export interface StripeEvent {
  id: string;
  type: string;
  session: {
    id: string;
    paymentStatus: string | null;
    amountTotal: number | null;
    currency: string | null;
    paymentId: string | null;
    tenantId: string | null;
  } | null;
}

/**
 * Checks a notification's `Stripe-Signature` header against the business's webhook secret and
 * reads it. Throws for a missing, malformed, wrong or stale signature; nothing in an unverified
 * body is trusted.
 */
export function verifyStripeEvent(
  webhookSecret: string,
  rawBody: Buffer,
  header: string | undefined,
  now: Date,
): StripeEvent {
  const parts = (header ?? '').split(',').map((part) => part.trim().split('='));
  const timestamp = Number(parts.find(([key]) => key === 't')?.[1]);
  const signatures = parts.filter(([key]) => key === 'v1').map(([, value]) => value ?? '');
  if (!Number.isInteger(timestamp) || signatures.length === 0) {
    throw new PaymentError('The notification is not signed', { retryable: false });
  }
  if (Math.abs(now.getTime() / 1000 - timestamp) > STRIPE_TOLERANCE_SECONDS) {
    throw new PaymentError('The notification is too old', { retryable: false });
  }
  const expected = createHmac('sha256', webhookSecret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest();
  const matches = signatures.some((signature) => {
    const given = Buffer.from(signature, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!matches)
    throw new PaymentError('The notification signature does not match', { retryable: false });

  let parsed: { id?: unknown; type?: unknown; data?: { object?: Record<string, unknown> } };
  try {
    parsed = JSON.parse(rawBody.toString('utf8')) as typeof parsed;
  } catch {
    throw new PaymentError('The notification is not readable', { retryable: false });
  }
  if (typeof parsed.id !== 'string' || typeof parsed.type !== 'string') {
    throw new PaymentError('The notification is not readable', { retryable: false });
  }
  const object = parsed.data?.object;
  const text = (value: unknown) => (typeof value === 'string' ? value : null);
  const metadata = (object?.metadata ?? {}) as Record<string, unknown>;
  return {
    id: parsed.id,
    type: parsed.type,
    session:
      object && object.object === 'checkout.session' && typeof object.id === 'string'
        ? {
            id: object.id,
            paymentStatus: text(object.payment_status),
            amountTotal: typeof object.amount_total === 'number' ? object.amount_total : null,
            currency: text(object.currency),
            paymentId: text(metadata.payment_id) ?? text(object.client_reference_id),
            tenantId: text(metadata.tenant_id),
          }
        : null,
  };
}

/** Signs a body the way Stripe does. For tests and the local stand-in only. */
export function signStripeEvent(webhookSecret: string, rawBody: string, at: Date): string {
  const seconds = Math.floor(at.getTime() / 1000);
  const digest = createHmac('sha256', webhookSecret).update(`${seconds}.${rawBody}`).digest('hex');
  return `t=${seconds},v1=${digest}`;
}

/** What a key looks like, without trusting it: Stripe secret or restricted keys. */
export const STRIPE_KEY_PATTERN = /^(sk|rk)_(live|test)_[A-Za-z0-9]{16,}$/;
export const STRIPE_WEBHOOK_SECRET_PATTERN = /^whsec_[A-Za-z0-9]{16,}$/;
/** The part of a key that may be shown: its kind and its last four characters. */
export const keyHint = (key: string): string =>
  `${key.slice(0, key.indexOf('_', 3) + 1)}…${key.slice(-4)}`;
