import { and, eq, schema, sql, withTenant, type Tx } from '@quotering/db';
import {
  INTEGRATION_PROVIDERS,
  type IntegrationConnection,
  type IntegrationProviderName,
} from '@quotering/shared';
import { badRequest, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { generateToken, hashToken } from '../identity/tokens';
import { lockKey } from '../leads/intake';
import type { MessagingDeps } from '../messaging/numbers';
import { decryptSecret, encryptSecret } from '../scheduling/calendar';
import { tenantOfState } from '../scheduling/sync';
import { CrmError, type CrmProvider, type CrmTokens } from './crm';

const { integrationConnections, syncRecords, users } = schema;

export interface IntegrationDeps extends MessagingDeps {
  /** The customer system this server can connect to, or null when none is configured. */
  crm: CrmProvider | null;
  /** Encrypts stored credentials and webhook secrets. */
  credentialsKey: Buffer | null;
  /** Sends webhook notifications. Replaceable in tests. */
  webhookFetch?: typeof fetch;
  /** Resolves a host name to its addresses. Replaceable in tests. */
  lookupHost?: (host: string) => Promise<string[]>;
}

const STATE_MINUTES = 10;
/** Jobber's access tokens last an hour. A token is replaced a little before that. */
const ACCESS_TOKEN_MINUTES = 55;

interface StoredTokens extends CrmTokens {
  expiresAt: string;
}

const seal = (key: Buffer, tokens: CrmTokens, now: Date): string =>
  encryptSecret(
    key,
    JSON.stringify({
      ...tokens,
      expiresAt: new Date(now.getTime() + ACCESS_TOKEN_MINUTES * 60_000).toISOString(),
    } satisfies StoredTokens),
  );

async function connectionRow(tx: Tx, tenantId: string, provider: IntegrationProviderName) {
  const [row] = await tx
    .select()
    .from(integrationConnections)
    .where(
      and(
        eq(integrationConnections.tenantId, tenantId),
        eq(integrationConnections.provider, provider),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Every customer system, with whether it is connected and how its records are getting on. */
export async function listIntegrations(
  deps: IntegrationDeps,
  actor: TenantActor,
): Promise<{ items: IntegrationConnection[] }> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const items: IntegrationConnection[] = [];
    for (const provider of INTEGRATION_PROVIDERS) {
      const [row] = await tx
        .select({ connection: integrationConnections, connectedByName: users.name })
        .from(integrationConnections)
        .leftJoin(users, eq(users.id, integrationConnections.connectedByUserId))
        .where(
          and(
            eq(integrationConnections.tenantId, actor.tenantId),
            eq(integrationConnections.provider, provider),
          ),
        )
        .limit(1);
      const [counts] = await tx
        .select({
          pending: sql<number>`count(*) filter (where ${syncRecords.status} = 'pending')::int`,
          failed: sql<number>`count(*) filter (where ${syncRecords.status} = 'failed')::int`,
        })
        .from(syncRecords)
        .where(
          and(
            eq(syncRecords.tenantId, actor.tenantId),
            eq(syncRecords.provider, provider),
            eq(syncRecords.entity, 'lead'),
          ),
        );
      const connection = row?.connection;
      const status = connection?.status ?? 'not_connected';
      const live = status === 'connected' || status === 'broken';
      const available = deps.crm?.name === provider && deps.credentialsKey !== null;
      items.push({
        provider,
        available,
        status,
        account: live ? (connection?.account ?? null) : null,
        connectedAt: live ? (connection?.connectedAt?.toISOString() ?? null) : null,
        connectedByName: live ? (row?.connectedByName ?? null) : null,
        capabilities: deps.crm?.capabilities ?? { clients: false, requests: false },
        lastSyncedAt: connection?.lastSyncedAt?.toISOString() ?? null,
        problem: status === 'broken' ? (connection?.problem ?? null) : null,
        pending: counts?.pending ?? 0,
        failed: counts?.failed ?? 0,
      });
    }
    return { items };
  });
}

/**
 * Starts connecting a customer system. The `state` in the address names the business and holds a
 * one-time value; only the value's hash is stored.
 */
export async function startIntegrationConnection(
  deps: IntegrationDeps,
  actor: TenantActor,
  provider: IntegrationProviderName,
): Promise<{ url: string }> {
  const { crm } = deps;
  if (!crm || crm.name !== provider || !deps.credentialsKey) {
    throw ruleViolation('This connection is not set up on this server');
  }
  const secret = generateToken();
  const now = clock(deps);
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const existing = await connectionRow(tx, actor.tenantId, provider);
    if (existing?.status === 'connected') {
      throw ruleViolation('Already connected. Disconnect first to connect another account.');
    }
    const pending = {
      status: 'connecting' as const,
      stateHash: hashToken(secret),
      stateExpiresAt: new Date(now.getTime() + STATE_MINUTES * 60_000),
      connectedByUserId: actor.userId,
      updatedAt: now,
    };
    await tx
      .insert(integrationConnections)
      .values({ tenantId: actor.tenantId, provider, ...pending, createdAt: now })
      .onConflictDoUpdate({
        target: [integrationConnections.tenantId, integrationConnections.provider],
        set: pending,
      });
  });
  return { url: crm.authUrl(`${actor.tenantId}.${secret}`) };
}

export { tenantOfState };

/** Finishes connecting. The one-time value works once and for ten minutes. */
export async function completeIntegrationConnection(
  deps: IntegrationDeps,
  actor: TenantActor,
  provider: IntegrationProviderName,
  input: { state: string; code: string },
): Promise<void> {
  const { crm, credentialsKey } = deps;
  if (!crm || crm.name !== provider || !credentialsKey) {
    throw ruleViolation('This connection is not set up on this server');
  }
  if (tenantOfState(input.state) !== actor.tenantId) throw badRequest('This link is not valid');
  const stateHash = hashToken(input.state.slice(input.state.indexOf('.') + 1));
  const now = clock(deps);

  // Spend the one-time value first, so a replayed link does nothing.
  const claimed = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .update(integrationConnections)
      .set({ stateHash: null, stateExpiresAt: null, updatedAt: now })
      .where(
        and(
          eq(integrationConnections.tenantId, actor.tenantId),
          eq(integrationConnections.provider, provider),
          eq(integrationConnections.status, 'connecting'),
          eq(integrationConnections.stateHash, stateHash),
          sql`${integrationConnections.stateExpiresAt} > ${now.toISOString()}::timestamptz`,
        ),
      )
      .returning({ tenantId: integrationConnections.tenantId }),
  );
  if (claimed.length === 0) throw badRequest('This link has expired or was already used');

  let granted: CrmTokens & { account: string | null };
  try {
    granted = await crm.connect(input.code);
  } catch (error) {
    if (error instanceof CrmError) {
      throw ruleViolation('Access was not given. Please try connecting again.');
    }
    throw error;
  }
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    await tx
      .update(integrationConnections)
      .set({
        status: 'connected',
        account: granted.account,
        encryptedTokens: seal(credentialsKey, granted, now),
        problem: null,
        connectedByUserId: actor.userId,
        connectedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(integrationConnections.tenantId, actor.tenantId),
          eq(integrationConnections.provider, provider),
        ),
      );
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'integration.connected',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { provider },
    });
  });
}

/** Removes the stored credentials. Records already copied stay in the other system. */
export async function disconnectIntegration(
  deps: IntegrationDeps,
  actor: TenantActor,
  provider: IntegrationProviderName,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const removed = await tx
      .delete(integrationConnections)
      .where(
        and(
          eq(integrationConnections.tenantId, actor.tenantId),
          eq(integrationConnections.provider, provider),
        ),
      )
      .returning({ tenantId: integrationConnections.tenantId });
    if (removed.length === 0) return;
    // Work that was waiting would only fail now. Past records keep their ids, so a later
    // connection to the same account does not copy them twice.
    await tx
      .update(syncRecords)
      .set({ status: 'failed', lastError: 'The connection was removed', updatedAt: clock(deps) })
      .where(
        and(
          eq(syncRecords.tenantId, actor.tenantId),
          eq(syncRecords.provider, provider),
          eq(syncRecords.status, 'pending'),
        ),
      );
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'integration.disconnected',
      targetType: 'tenant',
      targetId: actor.tenantId,
      metadata: { provider },
    });
  });
}

/**
 * A working access token, replaced first when it is about to run out. The business's tokens are
 * locked while this runs: with rotation, two refreshes at once would spend the same refresh token
 * and break the connection.
 */
export async function accessTokenFor(
  deps: IntegrationDeps,
  tenantId: string,
  provider: IntegrationProviderName,
): Promise<string> {
  const { crm, credentialsKey } = deps;
  if (!crm || !credentialsKey)
    throw new CrmError('Not set up on this server', { retryable: false });
  const now = clock(deps);
  const outcome = await withTenant(deps.db, tenantId, async (tx) => {
    await lockKey(tx, `crm-tokens:${tenantId}:${provider}`);
    const row = await connectionRow(tx, tenantId, provider);
    if (row?.status !== 'connected' || !row.encryptedTokens) {
      return {
        error: new CrmError('Not connected', { retryable: false, reconnect: true }),
      } as const;
    }
    const stored = JSON.parse(decryptSecret(credentialsKey, row.encryptedTokens)) as StoredTokens;
    if (new Date(stored.expiresAt).getTime() > now.getTime() + 60_000) {
      return { token: stored.accessToken } as const;
    }
    try {
      const fresh = await crm.refresh(stored.refreshToken);
      await tx
        .update(integrationConnections)
        .set({ encryptedTokens: seal(credentialsKey, fresh, now), updatedAt: now })
        .where(
          and(
            eq(integrationConnections.tenantId, tenantId),
            eq(integrationConnections.provider, provider),
          ),
        );
      return { token: fresh.accessToken } as const;
    } catch (error) {
      if (error instanceof CrmError && error.reconnect) {
        await markBroken(
          tx,
          tenantId,
          provider,
          'The connection stopped working. Connect again.',
          now,
        );
      }
      return { error } as const;
    }
  });
  if ('error' in outcome) throw outcome.error;
  return outcome.token;
}

export async function markBroken(
  tx: Tx,
  tenantId: string,
  provider: IntegrationProviderName,
  problem: string,
  now: Date,
): Promise<void> {
  await tx
    .update(integrationConnections)
    .set({ status: 'broken', problem, updatedAt: now })
    .where(
      and(
        eq(integrationConnections.tenantId, tenantId),
        eq(integrationConnections.provider, provider),
        eq(integrationConnections.status, 'connected'),
      ),
    );
  await recordAudit(tx, {
    tenantId,
    actorUserId: null,
    action: 'integration.broken',
    targetType: 'tenant',
    targetId: tenantId,
    metadata: { provider },
  });
}

export async function isConnected(
  tx: Tx,
  tenantId: string,
  provider: IntegrationProviderName,
): Promise<boolean> {
  return (await connectionRow(tx, tenantId, provider))?.status === 'connected';
}
