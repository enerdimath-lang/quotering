import { createHmac, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { and, desc, eq, newId, schema, sql, withTenant } from '@quotering/db';
import {
  MAX_WEBHOOK_ENDPOINTS,
  WEBHOOK_SIGNATURE_HEADER,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookEvent,
} from '@quotering/shared';
import { notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { webhookDeliverJob } from '../jobRegistry';
import { lockKey } from '../leads/intake';
import { decryptSecret, encryptSecret } from '../scheduling/calendar';
import type { IntegrationDeps } from './connections';
import { integrationsAllowed } from './events';

const { webhookDeliveries, webhookEndpoints } = schema;

const DELIVERY_TIMEOUT_MS = 10_000;

/** What a receiver gets: the event's id, its type, when it happened, and ids to look things up. */
export function webhookPayload(
  event: typeof schema.outboundEvents.$inferSelect,
): Record<string, unknown> {
  return {
    id: event.id,
    type: event.type,
    createdAt: event.createdAt.toISOString(),
    data: event.data,
  };
}

/** The signature header value: `t=<seconds>,v1=<hex HMAC-SHA256 of "<seconds>.<body>">`. */
export function signWebhook(secret: string, body: string, at: Date): string {
  const seconds = Math.floor(at.getTime() / 1000);
  const digest = createHmac('sha256', secret).update(`${seconds}.${body}`).digest('hex');
  return `t=${seconds},v1=${digest}`;
}

// ---- Addresses that must not be reached ----

const v4 = (address: string): number[] => address.split('.').map(Number);

/** True for loopback, private, link-local, shared, reserved and multicast addresses. */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    const [a = 0, b = 0, c = 0] = v4(address);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (kind === 6) {
    const words = expandIpv6(address);
    if (!words) return true;
    const [w0 = 0, w1 = 0, w2 = 0, w3 = 0, w4 = 0, w5 = 0, w6 = 0, w7 = 0] = words;
    const v4At = (high: number, low: number) =>
      `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
    const zeroPrefix = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0;
    // Forms that carry an IPv4 address inside: mapped (::ffff:a.b.c.d), compatible (::a.b.c.d),
    // NAT64 (64:ff9b::/96) and 6to4 (2002::/16). The IPv4 address inside decides.
    if (zeroPrefix && (w5 === 0xffff || w5 === 0) && (w6 !== 0 || w7 > 1)) {
      return isPrivateAddress(v4At(w6, w7));
    }
    if (w0 === 0x64 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
      return isPrivateAddress(v4At(w6, w7));
    }
    if (w0 === 0x2002) return isPrivateAddress(v4At(w1, w2));
    return (
      (zeroPrefix && w5 === 0 && w6 === 0 && w7 <= 1) || // :: and ::1
      (w0 & 0xfe00) === 0xfc00 || // unique local
      (w0 & 0xffc0) === 0xfe80 || // link-local
      (w0 & 0xff00) === 0xff00 || // multicast
      // Only global unicast (2000::/3) is public. Documentation space 2001:db8::/32 is not.
      (w0 & 0xe000) !== 0x2000 ||
      (w0 === 0x2001 && w1 === 0x0db8)
    );
  }
  return true;
}

/** An IPv6 address as its eight 16-bit words, or null when it cannot be read. */
export function expandIpv6(address: string): number[] | null {
  let text = address.toLowerCase().split('%')[0] ?? '';
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted?.[1]) {
    const parts = dotted[1].split('.').map(Number);
    if (parts.some((part) => part > 255)) return null;
    const [a = 0, b = 0, c = 0, d = 0] = parts;
    text = `${text.slice(0, -dotted[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const words = [
    ...head,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => '0'),
    ...tail,
  ];
  if (words.some((word) => !/^[0-9a-f]{1,4}$/.test(word))) return null;
  return words.map((word) => parseInt(word, 16));
}

const defaultLookup = async (host: string): Promise<string[]> =>
  (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

// ---- Managing addresses ----

type EndpointRow = typeof webhookEndpoints.$inferSelect;
const toEndpoint = (row: EndpointRow): WebhookEndpoint => ({
  id: row.id,
  url: row.url,
  events: row.events,
  active: row.active,
  createdAt: row.createdAt.toISOString(),
  lastDeliveryAt: row.lastDeliveryAt?.toISOString() ?? null,
  lastStatus: row.lastStatus ?? null,
});

export async function listWebhookEndpoints(
  deps: IntegrationDeps,
  actor: TenantActor,
): Promise<{ items: WebhookEndpoint[] }> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.tenantId, actor.tenantId))
      .orderBy(webhookEndpoints.createdAt),
  );
  return { items: rows.map(toEndpoint) };
}

/** Adds an address. Its signing secret is returned now and never again. */
export async function createWebhookEndpoint(
  deps: IntegrationDeps,
  actor: TenantActor,
  input: { url: string; events: WebhookEvent[] },
): Promise<{ endpoint: WebhookEndpoint; secret: string }> {
  const key = deps.credentialsKey;
  if (!key) throw ruleViolation('Notifications are not set up on this server');
  const secret = `whsec_${randomBytes(32).toString('base64url')}`;
  const now = clock(deps);
  const row = await withTenant(deps.db, actor.tenantId, async (tx) => {
    await lockKey(tx, `webhooks:${actor.tenantId}`);
    const [count] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.tenantId, actor.tenantId));
    if ((count?.n ?? 0) >= MAX_WEBHOOK_ENDPOINTS) {
      throw ruleViolation(`A business can have at most ${MAX_WEBHOOK_ENDPOINTS} addresses`);
    }
    const [created] = await tx
      .insert(webhookEndpoints)
      .values({
        id: newId(),
        tenantId: actor.tenantId,
        url: input.url,
        events: input.events,
        encryptedSecret: encryptSecret(key, secret),
        createdByUserId: actor.userId,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) throw ruleViolation('This address is already added');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'webhook.created',
      targetType: 'webhook_endpoint',
      targetId: created.id,
      metadata: { host: new URL(input.url).hostname, events: input.events },
    });
    return created;
  });
  return { endpoint: toEndpoint(row), secret };
}

export async function deleteWebhookEndpoint(
  deps: IntegrationDeps,
  actor: TenantActor,
  endpointId: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const removed = await tx
      .delete(webhookEndpoints)
      .where(
        and(eq(webhookEndpoints.tenantId, actor.tenantId), eq(webhookEndpoints.id, endpointId)),
      )
      .returning({ id: webhookEndpoints.id });
    if (removed.length === 0) throw notFound('Address');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'webhook.removed',
      targetType: 'webhook_endpoint',
      targetId: endpointId,
      metadata: {},
    });
  });
}

type DeliveryRow = typeof webhookDeliveries.$inferSelect;
const toDelivery = (row: DeliveryRow): WebhookDelivery => ({
  id: row.id,
  endpointId: row.endpointId,
  event: row.event,
  status: row.status,
  attempts: row.attempts,
  responseStatus: row.responseStatus,
  lastError: row.lastError,
  createdAt: row.createdAt.toISOString(),
  deliveredAt: row.deliveredAt?.toISOString() ?? null,
});

export async function listWebhookDeliveries(
  deps: IntegrationDeps,
  actor: TenantActor,
  endpointId: string,
): Promise<{ items: WebhookDelivery[] }> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const [endpoint] = await tx
      .select({ id: webhookEndpoints.id })
      .from(webhookEndpoints)
      .where(
        and(eq(webhookEndpoints.tenantId, actor.tenantId), eq(webhookEndpoints.id, endpointId)),
      );
    if (!endpoint) throw notFound('Address');
    const rows = await tx
      .select()
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.tenantId, actor.tenantId),
          eq(webhookDeliveries.endpointId, endpointId),
        ),
      )
      .orderBy(desc(webhookDeliveries.createdAt), desc(webhookDeliveries.id))
      .limit(100);
    return { items: rows.map(toDelivery) };
  });
}

/** Sends a failed notification again: the same delivery id and the same body. */
export async function retryWebhookDelivery(
  deps: IntegrationDeps,
  actor: TenantActor,
  deliveryId: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const [row] = await tx
      .update(webhookDeliveries)
      .set({ status: 'pending', attempts: 0, lastError: null })
      .where(
        and(
          eq(webhookDeliveries.tenantId, actor.tenantId),
          eq(webhookDeliveries.id, deliveryId),
          eq(webhookDeliveries.status, 'failed'),
        ),
      )
      .returning({ id: webhookDeliveries.id });
    if (!row) throw notFound('Failed notification');
    await deps.jobs.enqueue(
      webhookDeliverJob,
      { tenantId: actor.tenantId, deliveryId },
      { tx, singletonKey: `webhook:${deliveryId}` },
    );
  });
}

// ---- Sending ----

export type DeliveryOutcome = 'delivered' | 'failed' | 'skipped';

class DeliveryFailure extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly responseStatus: number | null = null,
  ) {
    super(message);
  }
}

/**
 * Sends one notification, signed with the address's secret. A receiver that does not answer with
 * 2xx gets it again, with growing pauses, up to the job's retry limit; then it is marked failed for
 * a person to send again. Redirects are not followed, and an address that resolves to a private
 * network is never contacted.
 */
export async function deliverWebhook(
  deps: IntegrationDeps,
  job: { tenantId: string; deliveryId: string },
  context: { lastAttempt?: boolean } = {},
): Promise<DeliveryOutcome> {
  const { tenantId, deliveryId } = job;
  const key = deps.credentialsKey;
  const loaded = await withTenant(deps.db, tenantId, async (tx) => {
    const [row] = await tx
      .select({ delivery: webhookDeliveries, endpoint: webhookEndpoints })
      .from(webhookDeliveries)
      .innerJoin(
        webhookEndpoints,
        and(
          eq(webhookEndpoints.tenantId, tenantId),
          eq(webhookEndpoints.id, webhookDeliveries.endpointId),
        ),
      )
      .where(and(eq(webhookDeliveries.tenantId, tenantId), eq(webhookDeliveries.id, deliveryId)))
      .limit(1);
    if (row && !(await integrationsAllowed(tx, tenantId))) return null;
    return row ?? null;
  });
  if (!loaded || loaded.delivery.status !== 'pending' || !loaded.endpoint.active || !key) {
    return 'skipped';
  }
  const { delivery, endpoint } = loaded;
  const now = clock(deps);
  const attempts = delivery.attempts + 1;

  const record = (
    values: Partial<typeof webhookDeliveries.$inferInsert>,
    final?: 'delivered' | 'failed',
  ) =>
    withTenant(deps.db, tenantId, async (tx) => {
      await tx
        .update(webhookDeliveries)
        .set({ attempts, ...values })
        .where(and(eq(webhookDeliveries.tenantId, tenantId), eq(webhookDeliveries.id, deliveryId)));
      if (final) {
        await tx
          .update(webhookEndpoints)
          .set({ lastDeliveryAt: now, lastStatus: final })
          .where(
            and(eq(webhookEndpoints.tenantId, tenantId), eq(webhookEndpoints.id, endpoint.id)),
          );
      }
    });

  try {
    const url = new URL(endpoint.url);
    const addresses = await (deps.lookupHost ?? defaultLookup)(url.hostname).catch(() => {
      throw new DeliveryFailure('The address could not be found', true);
    });
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
      throw new DeliveryFailure('The address points to a private network', false);
    }
    const body = JSON.stringify(delivery.payload);
    let response: Response;
    try {
      response = await (deps.webhookFetch ?? fetch)(endpoint.url, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          'user-agent': 'QuoteRing-Webhooks/1',
          [WEBHOOK_SIGNATURE_HEADER]: signWebhook(
            decryptSecret(key, endpoint.encryptedSecret),
            body,
            now,
          ),
          'quotering-event': delivery.event,
          'quotering-delivery': delivery.id,
        },
        body,
      });
    } catch {
      throw new DeliveryFailure('The receiver could not be reached', true);
    }
    // The answer's body is never read or stored.
    await response.body?.cancel().catch(() => undefined);
    if (response.status < 200 || response.status >= 300) {
      throw new DeliveryFailure(`The receiver answered ${response.status}`, true, response.status);
    }
    await record(
      { status: 'delivered', responseStatus: response.status, lastError: null, deliveredAt: now },
      'delivered',
    );
    return 'delivered';
  } catch (error) {
    const failure =
      error instanceof DeliveryFailure ? error : new DeliveryFailure('Something went wrong', true);
    if (failure.retryable && !context.lastAttempt) {
      await record({ responseStatus: failure.responseStatus, lastError: failure.message });
      throw failure;
    }
    await record(
      { status: 'failed', responseStatus: failure.responseStatus, lastError: failure.message },
      'failed',
    );
    return 'failed';
  }
}
