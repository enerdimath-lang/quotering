import { z } from 'zod';
import { idSchema } from './identity';

/**
 * Integrations: a connection to a customer system, signed notifications to a business's own
 * systems, and keys for the public API.
 *
 * Three rules hold throughout: a credential is never returned once it has been saved; whatever
 * leaves QuoteRing is recorded with its outcome, so a failure is visible and can be sent again;
 * and sending again never creates a second copy on the other side.
 */

// ---- Customer systems ----

export const INTEGRATION_PROVIDERS = ['jobber'] as const;
export type IntegrationProviderName = (typeof INTEGRATION_PROVIDERS)[number];
export const INTEGRATION_PROVIDER_LABELS: Record<IntegrationProviderName, string> = {
  jobber: 'Jobber',
};

export const CONNECTION_STATUSES = ['not_connected', 'connecting', 'connected', 'broken'] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];

/**
 * What is sent, field by field. It is fixed in code and shown on the screen, so a business can
 * see exactly what leaves QuoteRing before it connects.
 */
export const FIELD_MAPPINGS: Record<
  IntegrationProviderName,
  Array<{ from: string; to: string }>
> = {
  jobber: [
    { from: 'Customer name (first word)', to: 'Client first name' },
    { from: 'Customer name (the rest)', to: 'Client last name' },
    { from: 'Customer phone number', to: 'Client phone (primary)' },
    { from: 'Customer email address', to: 'Client email (primary)' },
    { from: 'Service of the lead', to: 'Request title' },
    { from: "The customer's message and postal code", to: 'Request details' },
  ],
};

/** Splits a name the way customer systems want it. One word goes to the last name's place. */
export function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: 'Customer', lastName: '' };
  if (parts.length === 1) return { firstName: parts[0] ?? '', lastName: '' };
  return { firstName: parts[0] ?? '', lastName: parts.slice(1).join(' ') };
}

export const integrationConnectionSchema = z.object({
  provider: z.enum(INTEGRATION_PROVIDERS),
  /** False when the server has no credentials for this provider. */
  available: z.boolean(),
  status: z.enum(CONNECTION_STATUSES),
  account: z.string().nullable(),
  connectedAt: z.iso.datetime().nullable(),
  connectedByName: z.string().nullable(),
  capabilities: z.object({ clients: z.boolean(), requests: z.boolean() }),
  lastSyncedAt: z.iso.datetime().nullable(),
  /** Why the connection stopped working. Never contains a credential or a provider response. */
  problem: z.string().nullable(),
  pending: z.number().int(),
  failed: z.number().int(),
});
export type IntegrationConnection = z.infer<typeof integrationConnectionSchema>;
export const integrationConnectResponseSchema = z.object({ url: z.string() });

export const INTEGRATION_SYNC_STATUSES = ['pending', 'synced', 'failed'] as const;
export type IntegrationSyncStatus = (typeof INTEGRATION_SYNC_STATUSES)[number];
export const SYNC_ENTITIES = ['contact', 'lead'] as const;
export type SyncEntity = (typeof SYNC_ENTITIES)[number];
export const SYNC_ENTITY_LABELS: Record<SyncEntity, string> = {
  contact: 'Customer',
  lead: 'Request for work',
};

export const syncRecordSchema = z.object({
  id: idSchema,
  provider: z.enum(INTEGRATION_PROVIDERS),
  entity: z.enum(SYNC_ENTITIES),
  entityId: idSchema,
  /** The customer's name, so a person can tell the rows apart. */
  label: z.string(),
  status: z.enum(INTEGRATION_SYNC_STATUSES),
  /** True once the record exists on the other side. */
  hasExternalId: z.boolean(),
  attempts: z.number().int(),
  lastError: z.string().nullable(),
  updatedAt: z.iso.datetime(),
});
export type SyncRecord = z.infer<typeof syncRecordSchema>;
export const syncRecordListSchema = z.object({ items: z.array(syncRecordSchema) });
export const syncListQuerySchema = z.object({
  status: z.enum(INTEGRATION_SYNC_STATUSES).optional(),
});

// ---- Notifications to a business's own systems (webhooks) ----

export const WEBHOOK_EVENTS = [
  'lead.created',
  'quote.accepted',
  'quote.rejected',
  'appointment.booked',
  'payment.received',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export const WEBHOOK_EVENT_LABELS: Record<WebhookEvent, string> = {
  'lead.created': 'A lead arrives',
  'quote.accepted': 'A customer accepts a quote',
  'quote.rejected': 'A customer declines a quote',
  'appointment.booked': 'A visit is booked',
  'payment.received': 'Stripe confirms a payment',
};

export const MAX_WEBHOOK_ENDPOINTS = 5;

/** Hosts a notification is never sent to, whatever they resolve to. */
const LOCAL_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i;

export const webhookUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' &&
        url.username === '' &&
        url.password === '' &&
        url.hostname.includes('.') &&
        !LOCAL_HOST.test(url.hostname) &&
        // An address written as numbers is refused: notifications go to named hosts only.
        !/^[\d.]+$/.test(url.hostname) &&
        !url.hostname.startsWith('[')
      );
    } catch {
      return false;
    }
  }, 'Use an https address of a public host, without a user name or password');

export const createWebhookRequestSchema = z.object({
  url: webhookUrlSchema,
  events: z
    .array(z.enum(WEBHOOK_EVENTS))
    .min(1, 'Choose at least one event')
    .refine((events) => new Set(events).size === events.length, 'Choose each event once'),
});
export const webhookEndpointSchema = z.object({
  id: idSchema,
  url: z.string(),
  events: z.array(z.enum(WEBHOOK_EVENTS)),
  active: z.boolean(),
  createdAt: z.iso.datetime(),
  lastDeliveryAt: z.iso.datetime().nullable(),
  lastStatus: z.enum(['delivered', 'failed']).nullable(),
});
export type WebhookEndpoint = z.infer<typeof webhookEndpointSchema>;
export const webhookEndpointListSchema = z.object({ items: z.array(webhookEndpointSchema) });
export const createWebhookResponseSchema = z.object({
  endpoint: webhookEndpointSchema,
  /** The signing secret. Returned once, when the address is added. */
  secret: z.string(),
});

export const DELIVERY_STATUSES = ['pending', 'delivered', 'failed'] as const;
export const webhookDeliverySchema = z.object({
  id: idSchema,
  endpointId: idSchema,
  event: z.enum(WEBHOOK_EVENTS),
  status: z.enum(DELIVERY_STATUSES),
  attempts: z.number().int(),
  /** The HTTP status the receiver answered with, if it answered. */
  responseStatus: z.number().int().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.iso.datetime(),
  deliveredAt: z.iso.datetime().nullable(),
});
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>;
export const webhookDeliveryListSchema = z.object({ items: z.array(webhookDeliverySchema) });

/** The header that carries the signature: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">`. */
export const WEBHOOK_SIGNATURE_HEADER = 'quotering-signature';
/** A receiver should refuse a notification whose time is further off than this. */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

// ---- Keys for the public API ----

export const API_KEY_SCOPES = ['leads:read', 'leads:write'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
export const API_KEY_SCOPE_LABELS: Record<ApiKeyScope, string> = {
  'leads:read': 'Read leads',
  'leads:write': 'Add leads',
};
export const MAX_API_KEYS = 10;
/** `qr_` then the kind, then 43 characters of randomness. Only a hash of it is stored. */
export const API_KEY_PATTERN = /^qr_live_[A-Za-z0-9_-]{43}$/;

export const createApiKeyRequestSchema = z.object({
  name: z.string().trim().min(2, 'Name this key').max(60),
  scopes: z
    .array(z.enum(API_KEY_SCOPES))
    .min(1, 'Choose what the key may do')
    .refine((scopes) => new Set(scopes).size === scopes.length, 'Choose each once'),
});
export const apiKeySchema = z.object({
  id: idSchema,
  name: z.string(),
  /** The first characters of the key, to tell keys apart. Not enough to use it. */
  prefix: z.string(),
  scopes: z.array(z.enum(API_KEY_SCOPES)),
  createdAt: z.iso.datetime(),
  createdByName: z.string().nullable(),
  lastUsedAt: z.iso.datetime().nullable(),
  revokedAt: z.iso.datetime().nullable(),
});
export type ApiKey = z.infer<typeof apiKeySchema>;
export const apiKeyListSchema = z.object({ items: z.array(apiKeySchema) });
export const createApiKeyResponseSchema = z.object({
  key: apiKeySchema,
  /** The key itself. Returned once, when it is made. */
  secret: z.string(),
});

// ---- The public API ----

export const publicApiLeadSchema = z.object({
  id: idSchema,
  status: z.string(),
  source: z.string(),
  customerName: z.string(),
  service: z.string().nullable(),
  postalCode: z.string().nullable(),
  message: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const publicApiLeadListSchema = z.object({
  items: z.array(publicApiLeadSchema),
  nextCursor: z.string().nullable(),
});
