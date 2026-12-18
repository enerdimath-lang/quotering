import { describe, expect, it } from 'vitest';
import {
  createStripeCheckout,
  keyHint,
  PaymentError,
  signStripeEvent,
  STRIPE_KEY_PATTERN,
  STRIPE_WEBHOOK_SECRET_PATTERN,
  verifyStripeEvent,
} from '../src/index';

const SECRET = `whsec_${'a'.repeat(24)}`;
const NOW = new Date('2027-03-08T15:00:00Z');
const event = {
  id: 'evt_1',
  type: 'checkout.session.completed',
  data: {
    object: {
      object: 'checkout.session',
      id: 'cs_test_1',
      payment_status: 'paid',
      amount_total: 30_000,
      currency: 'usd',
      client_reference_id: 'pay-1',
      metadata: { payment_id: 'pay-1', tenant_id: 'tenant-1' },
    },
  },
};

describe('Stripe notifications', () => {
  it('reads a correctly signed notification', () => {
    const body = JSON.stringify(event);
    expect(
      verifyStripeEvent(SECRET, Buffer.from(body), signStripeEvent(SECRET, body, NOW), NOW),
    ).toEqual({
      id: 'evt_1',
      type: 'checkout.session.completed',
      session: {
        id: 'cs_test_1',
        paymentStatus: 'paid',
        amountTotal: 30_000,
        currency: 'usd',
        paymentId: 'pay-1',
        tenantId: 'tenant-1',
      },
    });
  });

  it('accepts any of several signatures, as during a secret rollover', () => {
    const body = JSON.stringify(event);
    const good = signStripeEvent(SECRET, body, NOW);
    const header = `${good.split(',')[0]},v1=${'0'.repeat(64)},${good.split(',')[1]}`;
    expect(verifyStripeEvent(SECRET, Buffer.from(body), header, NOW).id).toBe('evt_1');
  });

  it('refuses a missing, wrong, tampered or stale signature', () => {
    const body = JSON.stringify(event);
    const signed = signStripeEvent(SECRET, body, NOW);
    const refuse = (raw: string, header: string | undefined, at = NOW) =>
      expect(() => verifyStripeEvent(SECRET, Buffer.from(raw), header, at)).toThrow(PaymentError);
    refuse(body, undefined);
    refuse(body, 'garbage');
    refuse(body, signStripeEvent(`whsec_${'b'.repeat(24)}`, body, NOW));
    refuse(body.replace('30000', '1'), signed);
    refuse(body, signed, new Date(NOW.getTime() + 301_000));
    refuse(body, signed, new Date(NOW.getTime() - 301_000));
  });

  it('reads an event that is not about a Checkout page as having no session', () => {
    const body = JSON.stringify({
      id: 'evt_2',
      type: 'charge.refunded',
      data: { object: { object: 'charge', id: 'ch_1' } },
    });
    expect(
      verifyStripeEvent(SECRET, Buffer.from(body), signStripeEvent(SECRET, body, NOW), NOW).session,
    ).toBeNull();
  });
});

describe('Stripe Checkout pages', () => {
  const input = {
    paymentId: 'pay-1',
    tenantId: 'tenant-1',
    amountCents: 12_345,
    currency: 'GBP',
    description: 'Bright Plumbing: quote 7',
    successUrl: 'https://app.example.com/p/bright/done',
    cancelUrl: 'https://app.example.com/p/bright/done?cancelled=1',
    expiresAt: new Date('2027-03-09T14:00:00Z'),
  };

  it('asks for one page with the amount, the currency and an idempotency key', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetch = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(
        new Response(
          JSON.stringify({ id: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' }),
          { status: 200 },
        ),
      );
    }) as typeof globalThis.fetch;
    expect(await createStripeCheckout('rk_test_key', input, fetch)).toEqual({
      sessionId: 'cs_1',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers['idempotency-key']).toBe('quotering-payment-pay-1');
    const form = Object.fromEntries(new URLSearchParams(calls[0]?.init.body as string));
    expect(form).toMatchObject({
      'line_items[0][price_data][currency]': 'gbp',
      'line_items[0][price_data][unit_amount]': '12345',
      expires_at: String(Math.floor(input.expiresAt.getTime() / 1000)),
    });
  });

  it('explains a refused key and retries only what may pass', async () => {
    const answer = (status: number) =>
      (() =>
        Promise.resolve(
          new Response('{"error":{"message":"acct_123 is restricted"}}', { status }),
        )) as unknown as typeof fetch;
    await expect(createStripeCheckout('k', input, answer(401))).rejects.toMatchObject({
      retryable: false,
    });
    await expect(createStripeCheckout('k', input, answer(500))).rejects.toMatchObject({
      retryable: true,
    });
    const failure = await createStripeCheckout('k', input, answer(400)).then(
      () => null,
      (error: unknown) => error as Error,
    );
    expect(failure?.message).not.toContain('acct_123');
  });
});

describe('keys', () => {
  it('recognises secret and restricted keys, and shows only their kind and end', () => {
    expect(STRIPE_KEY_PATTERN.test(`rk_live_${'A'.repeat(24)}`)).toBe(true);
    expect(STRIPE_KEY_PATTERN.test(`sk_test_${'A'.repeat(24)}`)).toBe(true);
    expect(STRIPE_KEY_PATTERN.test(`pk_live_${'A'.repeat(24)}`)).toBe(false);
    expect(STRIPE_WEBHOOK_SECRET_PATTERN.test(`whsec_${'A'.repeat(24)}`)).toBe(true);
    expect(keyHint(`rk_live_${'A'.repeat(20)}WXYZ`)).toBe('rk_live_…WXYZ');
  });
});
