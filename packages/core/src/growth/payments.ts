import { and, desc, eq, newId, schema, withTenant, type Tx } from '@quotering/db';
import type { Payment, PaymentStatus } from '@quotering/shared';
import { conflict, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { recordOutboundEvent } from '../integrations/events';
import { lockKey } from '../leads/intake';
import type { MessagingDeps } from '../messaging/numbers';
import { decryptSecret, encryptSecret } from '../scheduling/calendar';
import { textCustomer } from '../scheduling/notify';
import {
  createStripeCheckout,
  expireStripeCheckout,
  keyHint,
  PaymentError,
  STRIPE_KEY_PATTERN,
  STRIPE_WEBHOOK_SECRET_PATTERN,
  verifyStripeEvent,
} from './stripe';

const {
  contacts,
  leads,
  paymentConnections,
  paymentEvents,
  payments,
  quoteVersions,
  quotes,
  tenants,
  timelineEvents,
  businessProfiles,
} = schema;

export interface PaymentDeps extends MessagingDeps {
  credentialsKey: Buffer | null;
  webOrigin: string;
  apiUrl: string;
  /** Reaches Stripe. Replaceable in tests. */
  stripeFetch?: typeof fetch;
}

/** A payment page stays open this long. Stripe allows up to a day. */
const CHECKOUT_HOURS = 23;
/** Longer than Stripe may take to answer. Until then a request without a page is still being made. */
const PREPARING_MS = 2 * 60_000;

// ---- Connecting Stripe ----

export interface PaymentConnectionView {
  connected: boolean;
  keyHint: string | null;
  liveMode: boolean;
  connectedAt: string | null;
  /** The address to enter in Stripe's dashboard as the notification endpoint. */
  webhookUrl: string;
  /** False when the server cannot store credentials. */
  available: boolean;
}

export const stripeWebhookUrl = (apiUrl: string, tenantId: string) =>
  `${apiUrl}/webhooks/stripe/${tenantId}`;

export async function getPaymentConnection(
  deps: PaymentDeps,
  actor: TenantActor,
): Promise<PaymentConnectionView> {
  const [row] = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx.select().from(paymentConnections).where(eq(paymentConnections.tenantId, actor.tenantId)),
  );
  return {
    connected: Boolean(row),
    keyHint: row?.keyHint ?? null,
    liveMode: row?.liveMode === 1,
    connectedAt: row?.connectedAt.toISOString() ?? null,
    webhookUrl: stripeWebhookUrl(deps.apiUrl, actor.tenantId),
    available: deps.credentialsKey !== null,
  };
}

/** Saves the business's Stripe key and webhook secret, encrypted. Neither is shown again. */
export async function savePaymentConnection(
  deps: PaymentDeps,
  actor: TenantActor,
  input: { secretKey: string; webhookSecret: string },
): Promise<PaymentConnectionView> {
  const key = deps.credentialsKey;
  if (!key) throw ruleViolation('Payments are not set up on this server');
  if (!STRIPE_KEY_PATTERN.test(input.secretKey)) {
    throw ruleViolation('This does not look like a Stripe secret or restricted key');
  }
  if (!STRIPE_WEBHOOK_SECRET_PATTERN.test(input.webhookSecret)) {
    throw ruleViolation('This does not look like a Stripe webhook signing secret');
  }
  const now = clock(deps);
  const values = {
    provider: 'stripe' as const,
    encryptedSecretKey: encryptSecret(key, input.secretKey),
    encryptedWebhookSecret: encryptSecret(key, input.webhookSecret),
    keyHint: keyHint(input.secretKey),
    liveMode: input.secretKey.includes('_live_') ? 1 : 0,
    connectedByUserId: actor.userId,
    connectedAt: now,
  };
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx
      .insert(paymentConnections)
      .values({ tenantId: actor.tenantId, ...values })
      .onConflictDoUpdate({ target: paymentConnections.tenantId, set: values });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'payments.connected',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { provider: 'stripe', liveMode: values.liveMode === 1 },
    });
  });
  return getPaymentConnection(deps, actor);
}

export async function removePaymentConnection(
  deps: PaymentDeps,
  actor: TenantActor,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const removed = await tx
      .delete(paymentConnections)
      .where(eq(paymentConnections.tenantId, actor.tenantId))
      .returning({ tenantId: paymentConnections.tenantId });
    if (removed.length === 0) return;
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'payments.disconnected',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: {},
    });
  });
}

// ---- Asking for payment ----

type PaymentRow = typeof payments.$inferSelect;

async function viewOf(tx: Tx, tenantId: string, row: PaymentRow, now: Date): Promise<Payment> {
  const [quote] = await tx
    .select({ number: quotes.number, contactName: contacts.name })
    .from(quotes)
    .innerJoin(contacts, and(eq(contacts.tenantId, tenantId), eq(contacts.id, quotes.contactId)))
    .where(and(eq(quotes.tenantId, tenantId), eq(quotes.id, row.quoteId)));
  const status: PaymentStatus =
    row.status === 'pending' && row.expiresAt <= now ? 'expired' : row.status;
  return {
    id: row.id,
    quoteId: row.quoteId,
    quoteNumber: quote?.number ?? 0,
    contactName: quote?.contactName ?? '',
    amountCents: row.amountCents,
    currency: row.currency,
    status,
    url: status === 'pending' ? row.url : null,
    createdAt: row.createdAt.toISOString(),
    paidAt: row.paidAt?.toISOString() ?? null,
  };
}

export async function listPayments(
  deps: PaymentDeps,
  actor: TenantActor,
  query: { quoteId?: string | undefined; status?: PaymentStatus | undefined },
): Promise<{ items: Payment[] }> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const rows = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, actor.tenantId),
          query.quoteId ? eq(payments.quoteId, query.quoteId) : undefined,
        ),
      )
      .orderBy(desc(payments.createdAt), desc(payments.id))
      .limit(100);
    const items: Payment[] = [];
    for (const row of rows) items.push(await viewOf(tx, actor.tenantId, row, now));
    return { items: query.status ? items.filter((item) => item.status === query.status) : items };
  });
}

/**
 * Asks the customer to pay an accepted quote: makes a Stripe payment page for its total and texts
 * the link when the send rules allow. An open request for the same quote is reused.
 */
export async function requestPayment(
  deps: PaymentDeps,
  actor: TenantActor,
  input: { quoteId: string; notify: boolean },
): Promise<{
  payment: Payment;
  delivery: 'queued' | 'blocked' | 'no_channel' | 'not_sent';
  blockedReason: string | null;
}> {
  const key = deps.credentialsKey;
  if (!key) throw ruleViolation('Payments are not set up on this server');
  const now = clock(deps);

  // Everything is checked, and the request row claimed, before Stripe is called.
  const prepared = await withTenant(deps.db, actor.tenantId, async (tx) => {
    // One request at a time per quote, so two clicks cannot make two pages.
    await lockKey(tx, `payment-request:${input.quoteId}`);
    const [connection] = await tx
      .select()
      .from(paymentConnections)
      .where(eq(paymentConnections.tenantId, actor.tenantId));
    if (!connection) throw ruleViolation('Connect Stripe in the payment settings first');
    const [row] = await tx
      .select({ quote: quotes, totalCents: quoteVersions.totalCents })
      .from(quotes)
      .innerJoin(
        quoteVersions,
        and(
          eq(quoteVersions.tenantId, actor.tenantId),
          eq(quoteVersions.quoteId, quotes.id),
          eq(quoteVersions.version, quotes.currentVersion),
        ),
      )
      .where(and(eq(quotes.tenantId, actor.tenantId), eq(quotes.id, input.quoteId)));
    if (!row) throw notFound('Quote');
    if (row.quote.status !== 'accepted') {
      throw ruleViolation('Only a quote the customer accepted can be paid');
    }
    const [profile] = await tx
      .select({ currency: businessProfiles.currency })
      .from(businessProfiles)
      .where(eq(businessProfiles.tenantId, actor.tenantId));
    // The customer pays in the currency they were quoted in.
    const currency = row.quote.currency ?? profile?.currency;
    if (!currency) throw ruleViolation('Set the business currency first');

    const [open] = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, actor.tenantId),
          eq(payments.quoteId, input.quoteId),
          eq(payments.status, 'pending'),
        ),
      );
    if (open && open.expiresAt > now && open.url)
      return { kind: 'existing', payment: open } as const;
    if (open && !open.url && now.getTime() - open.createdAt.getTime() < PREPARING_MS) {
      throw conflict('A payment page is already being made for this quote. Try again in a moment.');
    }
    if (open) {
      await tx
        .update(payments)
        .set({ status: 'expired', updatedAt: now })
        .where(and(eq(payments.tenantId, actor.tenantId), eq(payments.id, open.id)));
    }
    const [paid] = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, actor.tenantId),
          eq(payments.quoteId, input.quoteId),
          eq(payments.status, 'paid'),
        ),
      );
    if (paid) throw ruleViolation('This quote is already paid');
    const [tenant] = await tx
      .select({ name: tenants.name, slug: tenants.slug })
      .from(tenants)
      .where(eq(tenants.id, actor.tenantId));
    const [created] = await tx
      .insert(payments)
      .values({
        id: newId(),
        tenantId: actor.tenantId,
        quoteId: input.quoteId,
        contactId: row.quote.contactId,
        provider: 'stripe',
        amountCents: row.totalCents,
        currency,
        expiresAt: new Date(now.getTime() + CHECKOUT_HOURS * 3_600_000),
        createdByUserId: actor.userId,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!created) throw new Error('The payment was not stored');
    return {
      kind: 'new',
      payment: created,
      secretKey: decryptSecret(key, connection.encryptedSecretKey),
      quoteNumber: row.quote.number,
      tenant: tenant ?? { name: 'Payment', slug: '' },
    } as const;
  });

  let payment: PaymentRow = prepared.payment;
  if (prepared.kind === 'new') {
    const done = `${deps.webOrigin}/p/${prepared.tenant.slug}/done`;
    try {
      const checkout = await createStripeCheckout(
        prepared.secretKey,
        {
          paymentId: payment.id,
          tenantId: actor.tenantId,
          amountCents: payment.amountCents,
          currency: payment.currency,
          description: `${prepared.tenant.name}: quote ${prepared.quoteNumber}`,
          successUrl: done,
          cancelUrl: `${done}?cancelled=1`,
          expiresAt: payment.expiresAt,
        },
        deps.stripeFetch,
      );
      const [updated] = await withTenant(deps.db, actor.tenantId, (tx) =>
        tx
          .update(payments)
          .set({ providerSessionId: checkout.sessionId, url: checkout.url, updatedAt: now })
          .where(
            and(
              eq(payments.tenantId, actor.tenantId),
              eq(payments.id, payment.id),
              eq(payments.status, 'pending'),
            ),
          )
          .returning(),
      );
      if (!updated) {
        // Withdrawn while Stripe was answering: its page must not stay open beside another one.
        await expireStripeCheckout(prepared.secretKey, checkout.sessionId, deps.stripeFetch);
        throw conflict('This payment request was replaced by another one. Reload the quote.');
      }
      payment = updated;
    } catch (error) {
      // Nothing was asked of the customer: the request is withdrawn and the reason shown.
      await withTenant(deps.db, actor.tenantId, (tx) =>
        tx
          .update(payments)
          .set({ status: 'cancelled', updatedAt: now })
          .where(
            and(
              eq(payments.tenantId, actor.tenantId),
              eq(payments.id, payment.id),
              eq(payments.status, 'pending'),
            ),
          ),
      );
      if (error instanceof PaymentError) throw ruleViolation(error.message);
      throw error;
    }
  }

  return withTenant(deps.db, actor.tenantId, async (tx) => {
    let delivery: 'queued' | 'blocked' | 'no_channel' | 'not_sent' = 'not_sent';
    let blockedReason: string | null = null;
    if (input.notify && payment.url) {
      const [tenant] = await tx
        .select({ name: tenants.name })
        .from(tenants)
        .where(eq(tenants.id, actor.tenantId));
      const sent = await textCustomer(deps, tx, actor.tenantId, payment.contactId, {
        body: `${tenant?.name ?? 'Payment'}: you can pay for your accepted quote here: ${payment.url}`,
        idempotencyKey: `payment:${payment.id}:link`,
        // The customer may have agreed to be contacted since the first try.
        retryBlocked: true,
        purpose: 'payment_request',
        now,
      });
      delivery = sent === null ? 'no_channel' : sent.status === 'blocked' ? 'blocked' : 'queued';
      blockedReason = sent?.blockedReason ?? null;
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'payment.requested',
      targetType: 'payment',
      targetId: payment.id,
      metadata: { quoteId: payment.quoteId, amountCents: payment.amountCents, delivery },
    });
    return { payment: await viewOf(tx, actor.tenantId, payment, now), delivery, blockedReason };
  });
}

// ---- Stripe's notifications ----

export type PaymentEventOutcome =
  | 'paid'
  /** Money arrived for a quote that was already paid. A person has to give one back. */
  | 'paid_twice'
  | 'already_paid'
  | 'expired'
  | 'duplicate'
  | 'ignored'
  | 'amount_mismatch'
  | 'unknown_payment';

/**
 * Handles one notification from Stripe for one business. The signature is checked with that
 * business's own secret before anything is read. Each notification is handled once; a payment is
 * marked paid only when the notification says so and the amount and currency match.
 */
export async function handleStripeEvent(
  deps: PaymentDeps,
  tenantId: string,
  rawBody: Buffer,
  signature: string | undefined,
): Promise<PaymentEventOutcome> {
  const key = deps.credentialsKey;
  if (!key) throw ruleViolation('Payments are not set up on this server');
  const now = clock(deps);
  const [connection] = await withTenant(deps.db, tenantId, (tx) =>
    tx.select().from(paymentConnections).where(eq(paymentConnections.tenantId, tenantId)),
  );
  if (!connection) throw notFound('Payment connection');
  const event = verifyStripeEvent(
    decryptSecret(key, connection.encryptedWebhookSecret),
    rawBody,
    signature,
    now,
  );

  const replaced: string[] = [];
  const outcome = await withTenant(deps.db, tenantId, async (tx) => {
    const record = async (outcome: PaymentEventOutcome) => {
      const inserted = await tx
        .insert(paymentEvents)
        .values({
          id: newId(),
          tenantId,
          provider: 'stripe',
          externalEventId: event.id,
          type: event.type.slice(0, 80),
          outcome,
          receivedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: paymentEvents.id });
      return inserted.length > 0;
    };
    const [seen] = await tx
      .select({ id: paymentEvents.id })
      .from(paymentEvents)
      .where(
        and(
          eq(paymentEvents.tenantId, tenantId),
          eq(paymentEvents.provider, 'stripe'),
          eq(paymentEvents.externalEventId, event.id),
        ),
      );
    if (seen) return 'duplicate';

    const session = event.session;
    const paidEvent =
      (event.type === 'checkout.session.completed' && session?.paymentStatus === 'paid') ||
      event.type === 'checkout.session.async_payment_succeeded';
    const expiredEvent = event.type === 'checkout.session.expired';
    if (
      !session ||
      (!paidEvent && !expiredEvent) ||
      (session.tenantId && session.tenantId !== tenantId)
    ) {
      return (await record('ignored')) ? 'ignored' : 'duplicate';
    }
    const [payment] = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.tenantId, tenantId), eq(payments.providerSessionId, session.id)))
      .for('update');
    if (!payment) return (await record('unknown_payment')) ? 'unknown_payment' : 'duplicate';

    if (expiredEvent) {
      if (payment.status === 'pending') {
        await tx
          .update(payments)
          .set({ status: 'expired', updatedAt: now })
          .where(and(eq(payments.tenantId, tenantId), eq(payments.id, payment.id)));
      }
      return (await record('expired')) ? 'expired' : 'duplicate';
    }
    if (payment.status === 'paid') {
      return (await record('already_paid')) ? 'already_paid' : 'duplicate';
    }
    if (
      session.amountTotal !== payment.amountCents ||
      session.currency?.toUpperCase() !== payment.currency
    ) {
      await record('amount_mismatch');
      await recordAudit(tx, {
        tenantId,
        actorUserId: null,
        action: 'payment.amount_mismatch',
        targetType: 'payment',
        targetId: payment.id,
        metadata: { expectedCents: payment.amountCents, reportedCents: session.amountTotal },
      });
      return 'amount_mismatch';
    }

    const [earlier] = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.tenantId, tenantId),
          eq(payments.quoteId, payment.quoteId),
          eq(payments.status, 'paid'),
        ),
      )
      .limit(1);
    await tx
      .update(payments)
      .set({ status: 'paid', paidAt: now, updatedAt: now })
      .where(and(eq(payments.tenantId, tenantId), eq(payments.id, payment.id)));
    // Any other open request for the same quote must not be paid as well.
    const others = await tx
      .update(payments)
      .set({ status: 'cancelled', url: null, updatedAt: now })
      .where(
        and(
          eq(payments.tenantId, tenantId),
          eq(payments.quoteId, payment.quoteId),
          eq(payments.status, 'pending'),
        ),
      )
      .returning({ sessionId: payments.providerSessionId });
    for (const other of others) if (other.sessionId) replaced.push(other.sessionId);
    const [quote] = await tx
      .select({ leadId: quotes.leadId, number: quotes.number })
      .from(quotes)
      .where(and(eq(quotes.tenantId, tenantId), eq(quotes.id, payment.quoteId)));
    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId,
      contactId: payment.contactId,
      leadId: quote?.leadId ?? null,
      type: 'payment_received',
      actorUserId: null,
      data: {
        number: String(quote?.number ?? ''),
        amountCents: payment.amountCents,
        ...(earlier ? { duplicate: true } : {}),
      },
      createdAt: now,
    });
    if (quote?.leadId) {
      await tx
        .update(leads)
        .set({ status: 'won', updatedAt: now })
        .where(and(eq(leads.tenantId, tenantId), eq(leads.id, quote.leadId)));
    }
    await recordOutboundEvent(tx, {
      tenantId,
      type: 'payment.received',
      entityId: payment.id,
      data: {
        paymentId: payment.id,
        quoteId: payment.quoteId,
        amountCents: payment.amountCents,
        currency: payment.currency,
      },
      now,
    });
    await recordAudit(tx, {
      tenantId,
      actorUserId: null,
      action: earlier ? 'payment.paid_twice' : 'payment.paid',
      targetType: 'payment',
      targetId: payment.id,
      metadata: { amountCents: payment.amountCents, provider: 'stripe' },
    });
    const result = earlier ? 'paid_twice' : 'paid';
    await record(result);
    return result;
  });
  // After the payment is stored. A page that could not be closed is noticed if it is ever paid.
  for (const sessionId of replaced) {
    await expireStripeCheckout(
      decryptSecret(key, connection.encryptedSecretKey),
      sessionId,
      deps.stripeFetch,
    );
  }
  return outcome;
}
