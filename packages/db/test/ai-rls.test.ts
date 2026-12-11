import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  createPool,
  eq,
  newId,
  schema,
  withTenant,
  type Database,
} from '../src/index';
import { testUrls, withAdmin } from '../src/testing';

const { conversations, messages, qualificationStates, aiRuns, aiToolCalls } = schema;

const side = () => ({
  tenant: newId(),
  contact: newId(),
  conversation: newId(),
  message: newId(),
  run: newId(),
  toolCall: newId(),
});
const a = side();
const b = side();

let pool: pg.Pool;
let db: Database;

beforeAll(async () => {
  pool = createPool(testUrls().appUrl, { max: 3 });
  db = createDatabase(pool);
  await withAdmin(async (admin) => {
    for (const s of [a, b]) {
      await admin.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [
        s.tenant,
        'Assistant',
        `ai-${s.tenant.slice(-12)}`,
      ]);
      await admin.query(
        "insert into contacts (id, tenant_id, name, name_key) values ($1, $2, 'Visitor', 'visitor')",
        [s.contact, s.tenant],
      );
      await admin.query(
        `insert into conversations (id, tenant_id, contact_id, channel, address)
         values ($1, $2, $3, 'web_chat', $4)`,
        [s.conversation, s.tenant, s.contact, `hash-${s.conversation}`],
      );
      await admin.query(
        `insert into messages (id, tenant_id, conversation_id, direction, author, body, status)
         values ($1, $2, $3, 'inbound', 'customer', 'Hello', 'received')`,
        [s.message, s.tenant, s.conversation],
      );
      await admin.query(
        'insert into qualification_states (conversation_id, tenant_id) values ($1, $2)',
        [s.conversation, s.tenant],
      );
      await admin.query(
        `insert into ai_runs (id, tenant_id, conversation_id, message_id, status, provider, schema_name)
         values ($1, $2, $3, $4, 'applied', 'mock', 'ai_turn_v1')`,
        [s.run, s.tenant, s.conversation, s.message],
      );
      await admin.query(
        `insert into ai_tool_calls (id, tenant_id, run_id, tool, status)
         values ($1, $2, $3, 'get_opening_hours', 'ok')`,
        [s.toolCall, s.tenant, s.run],
      );
    }
  });
});

afterAll(async () => {
  await withAdmin(async (admin) => {
    await admin.query('delete from tenants where id = any($1::uuid[])', [[a.tenant, b.tenant]]);
  });
  await pool.end();
});

describe('assistant records', () => {
  it('are visible only inside their own business', async () => {
    const seen = await withTenant(db, a.tenant, async (tx) => ({
      states: await tx.select({ id: qualificationStates.conversationId }).from(qualificationStates),
      runs: await tx.select({ id: aiRuns.id }).from(aiRuns),
      tools: await tx.select({ id: aiToolCalls.id }).from(aiToolCalls),
      chats: await tx.select({ id: conversations.id }).from(conversations),
    }));
    expect(seen.states).toEqual([{ id: a.conversation }]);
    expect(seen.runs).toEqual([{ id: a.run }]);
    expect(seen.tools).toEqual([{ id: a.toolCall }]);
    expect(seen.chats).toEqual([{ id: a.conversation }]);
  });

  it('cannot be read, changed or removed from another business', async () => {
    const result = await withTenant(db, a.tenant, async (tx) => ({
      read: await tx.select().from(aiRuns).where(eq(aiRuns.id, b.run)),
      updated: await tx
        .update(qualificationStates)
        .set({ summary: 'tampered' })
        .where(eq(qualificationStates.conversationId, b.conversation))
        .returning({ id: qualificationStates.conversationId }),
      deleted: await tx
        .delete(aiToolCalls)
        .where(eq(aiToolCalls.id, b.toolCall))
        .returning({ id: aiToolCalls.id }),
      takenOver: await tx
        .update(conversations)
        .set({ aiMode: 'human' })
        .where(eq(conversations.id, b.conversation))
        .returning({ id: conversations.id }),
    }));
    expect(result).toEqual({ read: [], updated: [], deleted: [], takenOver: [] });
  });

  it('cannot be written for another business, or pointed at its records', async () => {
    // A row for the other business.
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(aiRuns).values({
          id: newId(),
          tenantId: b.tenant,
          conversationId: b.conversation,
          messageId: b.message,
          status: 'applied',
          provider: 'mock',
          schemaName: 'ai_turn_v1',
        }),
      ),
    ).rejects.toThrow();
    // An own row that names the other business's conversation, message or run.
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(aiRuns).values({
          id: newId(),
          tenantId: a.tenant,
          conversationId: b.conversation,
          messageId: b.message,
          status: 'applied',
          provider: 'mock',
          schemaName: 'ai_turn_v1',
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(aiToolCalls).values({
          id: newId(),
          tenantId: a.tenant,
          runId: b.run,
          tool: 'get_opening_hours',
          status: 'ok',
        }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx
          .insert(qualificationStates)
          .values({ conversationId: b.conversation, tenantId: a.tenant }),
      ),
    ).rejects.toThrow();
  });

  it('show nothing without a business in scope', async () => {
    const client = await pool.connect();
    try {
      for (const table of ['qualification_states', 'ai_runs', 'ai_tool_calls']) {
        const result = await client.query(`select count(*)::int as n from ${table}`);
        expect((result.rows[0] as { n: number }).n).toBe(0);
      }
    } finally {
      client.release();
    }
  });
});

describe('rules the database keeps', () => {
  it('answers each customer message with at most one run', async () => {
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(aiRuns).values({
          id: newId(),
          tenantId: a.tenant,
          conversationId: a.conversation,
          messageId: a.message,
          status: 'discarded',
          provider: 'mock',
          schemaName: 'ai_turn_v1',
        }),
      ),
    ).rejects.toThrow();
  });

  it('ties a phone number to phone channels and a reason to every review request', async () => {
    const update = (values: Partial<typeof conversations.$inferInsert>) =>
      withTenant(db, a.tenant, (tx) =>
        tx.update(conversations).set(values).where(eq(conversations.id, a.conversation)),
      );
    await expect(update({ channel: 'sms' })).rejects.toThrow();
    await expect(update({ needsReview: true })).rejects.toThrow();
    await expect(update({ reviewReason: 'safety' })).rejects.toThrow();
    await expect(update({ needsReview: true, reviewReason: 'safety' })).resolves.toBeDefined();
    await expect(update({ unreadCount: -1 })).rejects.toThrow();
  });

  it('requires an author that matches the direction of a message', async () => {
    const insert = (direction: 'inbound' | 'outbound', author: 'customer' | 'assistant') =>
      withTenant(db, a.tenant, (tx) =>
        tx.insert(messages).values({
          id: newId(),
          tenantId: a.tenant,
          conversationId: a.conversation,
          direction,
          author,
          body: 'Hello',
          status: direction === 'inbound' ? 'received' : 'sent',
          ...(direction === 'outbound' ? { purpose: 'conversation' as const } : {}),
        }),
      );
    await expect(insert('outbound', 'customer')).rejects.toThrow();
    await expect(insert('inbound', 'assistant')).rejects.toThrow();
    await expect(insert('outbound', 'assistant')).resolves.toBeDefined();
  });
});
