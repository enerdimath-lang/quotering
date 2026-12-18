import { createHash, randomBytes } from 'node:crypto';
import {
  and,
  desc,
  eq,
  isNull,
  lt,
  newId,
  or,
  schema,
  sql,
  withScope,
  withTenant,
} from '@quotering/db';
import {
  API_KEY_PATTERN,
  EMPTY_UTM,
  MAX_API_KEYS,
  type ApiKey,
  type ApiKeyScope,
} from '@quotering/shared';
import type { z } from 'zod';
import type { publicApiCreateLeadSchema, publicApiLeadSchema } from '@quotering/shared';
import { notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock, type IdentityDeps } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { createLeadIn, lockKey } from '../leads/intake';

const { apiKeys, contacts, leads, services, tenants, users } = schema;

export type ApiKeyDeps = Pick<IdentityDeps, 'db' | 'now'>;

const hashKey = (secret: string): string => createHash('sha256').update(secret).digest('hex');
/** `last_used_at` is written at most this often, so a busy key does not write on every call. */
const TOUCH_MS = 5 * 60_000;

type KeyRow = typeof apiKeys.$inferSelect;
const toKey = (row: KeyRow, createdByName: string | null): ApiKey => ({
  id: row.id,
  name: row.name,
  prefix: row.prefix,
  scopes: row.scopes,
  createdAt: row.createdAt.toISOString(),
  createdByName,
  lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  revokedAt: row.revokedAt?.toISOString() ?? null,
});

export async function listApiKeys(
  deps: ApiKeyDeps,
  actor: TenantActor,
): Promise<{ items: ApiKey[] }> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({ key: apiKeys, createdByName: users.name })
      .from(apiKeys)
      .leftJoin(users, eq(users.id, apiKeys.createdByUserId))
      .where(eq(apiKeys.tenantId, actor.tenantId))
      .orderBy(desc(apiKeys.createdAt)),
  );
  return { items: rows.map((row) => toKey(row.key, row.createdByName)) };
}

/** Makes a key. The key itself is returned now and never again; only its hash is kept. */
export async function createApiKey(
  deps: ApiKeyDeps,
  actor: TenantActor,
  input: { name: string; scopes: ApiKeyScope[] },
): Promise<{ key: ApiKey; secret: string }> {
  const secret = `qr_live_${randomBytes(32).toString('base64url')}`;
  const now = clock(deps);
  const row = await withTenant(deps.db, actor.tenantId, async (tx) => {
    await lockKey(tx, `api-keys:${actor.tenantId}`);
    const [count] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(apiKeys)
      .where(and(eq(apiKeys.tenantId, actor.tenantId), isNull(apiKeys.revokedAt)));
    if ((count?.n ?? 0) >= MAX_API_KEYS) {
      throw ruleViolation(`A business can have at most ${MAX_API_KEYS} keys in use`);
    }
    const [created] = await tx
      .insert(apiKeys)
      .values({
        id: newId(),
        tenantId: actor.tenantId,
        name: input.name,
        prefix: secret.slice(0, 12),
        keyHash: hashKey(secret),
        scopes: input.scopes,
        createdByUserId: actor.userId,
        createdAt: now,
      })
      .returning();
    if (!created) throw new Error('The key was not stored');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'api_key.created',
      targetType: 'api_key',
      targetId: created.id,
      metadata: { scopes: input.scopes },
    });
    return created;
  });
  const [author] = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx.select({ name: users.name }).from(users).where(eq(users.id, actor.userId)),
  );
  return { key: toKey(row, author?.name ?? null), secret };
}

/** Stops a key working at once. The record stays, to show who made it and when it was used. */
export async function revokeApiKey(
  deps: ApiKeyDeps,
  actor: TenantActor,
  keyId: string,
): Promise<void> {
  const now = clock(deps);
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const revoked = await tx
      .update(apiKeys)
      .set({ revokedAt: now })
      .where(
        and(eq(apiKeys.tenantId, actor.tenantId), eq(apiKeys.id, keyId), isNull(apiKeys.revokedAt)),
      )
      .returning({ id: apiKeys.id });
    if (revoked.length === 0) throw notFound('Key');
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'api_key.revoked',
      targetType: 'api_key',
      targetId: keyId,
      metadata: {},
    });
  });
}

export interface ApiKeyActor {
  tenantId: string;
  keyId: string;
  scopes: readonly ApiKeyScope[];
}

/**
 * The business a key belongs to, or null for a key that is malformed, unknown, revoked, or
 * belongs to a business that is not active. The key is looked up by its hash only.
 */
export async function resolveApiKey(deps: ApiKeyDeps, secret: string): Promise<ApiKeyActor | null> {
  if (!API_KEY_PATTERN.test(secret)) return null;
  const keyHash = hashKey(secret);
  const [row] = await withScope(deps.db, { apiKeyHash: keyHash }, (tx) =>
    tx
      .select({ id: apiKeys.id, tenantId: apiKeys.tenantId, scopes: apiKeys.scopes })
      .from(apiKeys)
      .where(and(eq(apiKeys.keyHash, keyHash), isNull(apiKeys.revokedAt)))
      .limit(1),
  );
  if (!row) return null;
  const now = clock(deps);
  const active = await withTenant(deps.db, row.tenantId, async (tx) => {
    const [tenant] = await tx
      .select({ status: tenants.status })
      .from(tenants)
      .where(eq(tenants.id, row.tenantId));
    if (tenant?.status !== 'active') return false;
    await tx
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(
        and(
          eq(apiKeys.tenantId, row.tenantId),
          eq(apiKeys.id, row.id),
          or(
            isNull(apiKeys.lastUsedAt),
            lt(apiKeys.lastUsedAt, new Date(now.getTime() - TOUCH_MS)),
          ),
        ),
      );
    return true;
  });
  return active ? { tenantId: row.tenantId, keyId: row.id, scopes: row.scopes } : null;
}

// ---- The public API ----

type ApiLead = z.infer<typeof publicApiLeadSchema>;

async function apiLead(deps: ApiKeyDeps, tenantId: string, leadId: string): Promise<ApiLead> {
  const [row] = await withTenant(deps.db, tenantId, (tx) =>
    tx
      .select({ lead: leads, customerName: contacts.name, service: services.name })
      .from(leads)
      .innerJoin(contacts, and(eq(contacts.tenantId, tenantId), eq(contacts.id, leads.contactId)))
      .leftJoin(services, and(eq(services.tenantId, tenantId), eq(services.id, leads.serviceId)))
      .where(and(eq(leads.tenantId, tenantId), eq(leads.id, leadId))),
  );
  if (!row) throw notFound('Lead');
  return toApiLead(row);
}

const toApiLead = (row: {
  lead: typeof leads.$inferSelect;
  customerName: string;
  service: string | null;
}): ApiLead => ({
  id: row.lead.id,
  status: row.lead.status,
  source: row.lead.source,
  customerName: row.customerName,
  service: row.service,
  postalCode: row.lead.postalCode,
  message: row.lead.message,
  createdAt: row.lead.createdAt.toISOString(),
  updatedAt: row.lead.updatedAt.toISOString(),
});

const encodeCursor = (lead: { createdAt: Date; id: string }) =>
  Buffer.from(`${lead.createdAt.toISOString()}|${lead.id}`).toString('base64url');
function decodeCursor(cursor: string): { createdAt: Date; id: string } | null {
  const [at, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  const createdAt = at ? new Date(at) : null;
  if (!createdAt || Number.isNaN(createdAt.getTime()) || !id || !/^[0-9a-f-]{36}$/.test(id)) {
    return null;
  }
  return { createdAt, id };
}

/** The business's leads, newest first. Test leads are left out. No phone numbers or emails. */
export async function listLeadsForApi(
  deps: ApiKeyDeps,
  actor: ApiKeyActor,
  query: { cursor?: string | undefined; limit: number },
): Promise<{ items: ApiLead[]; nextCursor: string | null }> {
  const after = query.cursor ? decodeCursor(query.cursor) : null;
  if (query.cursor && !after) throw ruleViolation('This cursor is not valid');
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({ lead: leads, customerName: contacts.name, service: services.name })
      .from(leads)
      .innerJoin(
        contacts,
        and(eq(contacts.tenantId, actor.tenantId), eq(contacts.id, leads.contactId)),
      )
      .leftJoin(
        services,
        and(eq(services.tenantId, actor.tenantId), eq(services.id, leads.serviceId)),
      )
      .where(
        and(
          eq(leads.tenantId, actor.tenantId),
          eq(leads.isTest, false),
          after
            ? sql`(${leads.createdAt}, ${leads.id}) < (${after.createdAt.toISOString()}::timestamptz, ${after.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(leads.createdAt), desc(leads.id))
      .limit(query.limit + 1),
  );
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map(toApiLead),
    nextCursor: rows.length > query.limit && last ? encodeCursor(last.lead) : null,
  };
}

/**
 * Adds a lead sent by the business's own system. The caller states that the customer agreed to be
 * contacted; that statement is recorded as given through the API. The same `Idempotency-Key`
 * creates one lead.
 */
export async function createLeadForApi(
  deps: ApiKeyDeps,
  actor: ApiKeyActor,
  input: z.infer<typeof publicApiCreateLeadSchema>,
  idempotencyKey: string | null,
): Promise<{ lead: ApiLead; created: boolean }> {
  const now = clock(deps);
  const result = await withTenant(deps.db, actor.tenantId, async (tx) => {
    if (input.serviceId) {
      const [service] = await tx
        .select({ id: services.id })
        .from(services)
        .where(and(eq(services.tenantId, actor.tenantId), eq(services.id, input.serviceId)))
        .limit(1);
      if (!service) throw notFound('Service');
    }
    return createLeadIn(
      tx,
      actor.tenantId,
      {
        name: input.name,
        phone: input.phone,
        email: input.email,
        postalCode: input.postalCode,
        source: 'other',
        serviceId: input.serviceId,
        message: input.message,
        referredBy: null,
        utm: EMPTY_UTM,
        referrer: null,
        landingPage: null,
        idempotencyKey: idempotencyKey ? `api:${actor.keyId}:${idempotencyKey}` : null,
        consent: { contact: true, marketing: null, source: 'api' },
        actorUserId: null,
      },
      now,
    );
  });
  return { lead: await apiLead(deps, actor.tenantId, result.leadId), created: result.created };
}
