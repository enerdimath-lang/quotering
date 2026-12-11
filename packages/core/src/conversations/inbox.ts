import {
  aliasedTable,
  and,
  asc,
  desc,
  eq,
  gt,
  isNull,
  newId,
  or,
  schema,
  sql,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  AI_LANGUAGES,
  decodeCursor,
  encodeCursor,
  roleHasPermission,
  type AiMode,
  type Conversation,
  type ConversationDetail,
  type ConversationFilter,
  type ConversationMessage,
  type ConversationStatus,
  type Qualification,
} from '@quotering/shared';
import { z } from 'zod';
import { buildBrief, ensureState } from '../ai/turn';
import { badRequest, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { lockKey } from '../leads/intake';
import { findLeadIn } from '../leads/leads';
import type { MessagingDeps } from '../messaging/numbers';
import { loadServices } from '../setup/catalogue';
import { sendInConversation } from './outbound';

const {
  conversations,
  messages,
  contacts,
  memberships,
  users,
  qualificationStates,
  timelineEvents,
} = schema;

const MESSAGE_LIMIT = 200;
const cursorSchema = z.object({ t: z.iso.datetime(), id: z.uuid() });

/** Conversations are ordered by their newest message; one without messages by when it began. */
const sortKey = sql<Date>`coalesce(${conversations.lastMessageAt}, ${conversations.createdAt})`;

function selectConversations(tx: Tx, tenantId: string) {
  return tx
    .select({
      conversation: conversations,
      contactName: contacts.name,
      assignedName: users.name,
    })
    .from(conversations)
    .innerJoin(
      contacts,
      and(eq(contacts.tenantId, tenantId), eq(contacts.id, conversations.contactId)),
    )
    .leftJoin(
      memberships,
      and(
        eq(memberships.tenantId, tenantId),
        eq(memberships.id, conversations.assignedMembershipId),
      ),
    )
    .leftJoin(users, eq(users.id, memberships.userId));
}

type Row = Awaited<ReturnType<typeof selectConversations>>[number];

const toConversation = ({ conversation, contactName, assignedName }: Row): Conversation => ({
  id: conversation.id,
  channel: conversation.channel,
  status: conversation.status,
  contactId: conversation.contactId,
  contactName,
  // A website chat's address is the hash of its access token: never shown.
  address: conversation.channel === 'web_chat' ? null : conversation.address,
  leadId: conversation.leadId,
  aiMode: conversation.aiMode,
  needsReview: conversation.needsReview,
  reviewReason: conversation.reviewReason,
  assignedMembershipId: conversation.assignedMembershipId,
  assignedName,
  unreadCount: conversation.unreadCount,
  lastMessageAt: conversation.lastMessageAt?.toISOString() ?? null,
  lastMessagePreview: conversation.lastMessagePreview,
  createdAt: conversation.createdAt.toISOString(),
});

async function readConversation(tx: Tx, tenantId: string, conversationId: string): Promise<Row> {
  const [row] = await selectConversations(tx, tenantId)
    .where(and(eq(conversations.tenantId, tenantId), eq(conversations.id, conversationId)))
    .limit(1);
  if (!row) throw notFound('Conversation');
  return row;
}

// ---- Reading ----

export async function listConversations(
  deps: MessagingDeps,
  actor: TenantActor,
  query: { filter: ConversationFilter; limit: number; cursor?: string | undefined },
): Promise<{ items: Conversation[]; nextCursor: string | null }> {
  const cursor = query.cursor ? decodeCursor(query.cursor, cursorSchema) : null;
  if (query.cursor && !cursor) throw badRequest('The cursor is not valid');

  const filter =
    query.filter === 'closed'
      ? eq(conversations.status, 'closed')
      : and(
          eq(conversations.status, 'open'),
          query.filter === 'needs_review'
            ? eq(conversations.needsReview, true)
            : query.filter === 'mine'
              ? eq(conversations.assignedMembershipId, actor.membershipId)
              : query.filter === 'unassigned'
                ? isNull(conversations.assignedMembershipId)
                : undefined,
        );

  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    selectConversations(tx, actor.tenantId)
      .where(
        and(
          eq(conversations.tenantId, actor.tenantId),
          filter,
          cursor
            ? or(
                sql`${sortKey} < ${cursor.t}::timestamptz`,
                and(
                  sql`${sortKey} = ${cursor.t}::timestamptz`,
                  sql`${conversations.id} < ${cursor.id}::uuid`,
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(sortKey), desc(conversations.id))
      .limit(query.limit + 1),
  );
  const hasMore = rows.length > query.limit;
  const visible = hasMore ? rows.slice(0, query.limit) : rows;
  const last = visible.at(-1)?.conversation;
  return {
    items: visible.map(toConversation),
    nextCursor:
      hasMore && last
        ? encodeCursor({
            t: (last.lastMessageAt ?? last.createdAt).toISOString(),
            id: last.id,
          })
        : null,
  };
}

async function loadDetail(tx: Tx, tenantId: string, row: Row): Promise<ConversationDetail> {
  const conversation = row.conversation;
  const authorMembership = aliasedTable(memberships, 'author_membership');
  const authorUser = aliasedTable(users, 'author_user');
  const newest = await tx
    .select({ message: messages, authorName: authorUser.name })
    .from(messages)
    .leftJoin(
      authorMembership,
      and(
        eq(authorMembership.tenantId, tenantId),
        eq(authorMembership.id, messages.authorMembershipId),
      ),
    )
    .leftJoin(authorUser, eq(authorUser.id, authorMembership.userId))
    .where(and(eq(messages.tenantId, tenantId), eq(messages.conversationId, conversation.id)))
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(MESSAGE_LIMIT);

  const [state] = await tx
    .select()
    .from(qualificationStates)
    .where(
      and(
        eq(qualificationStates.tenantId, tenantId),
        eq(qualificationStates.conversationId, conversation.id),
      ),
    )
    .limit(1);
  let qualification: Qualification | null = null;
  if (state) {
    const [service] = state.serviceId ? await loadServices(tx, tenantId, state.serviceId) : [];
    const language = AI_LANGUAGES.find((candidate) => candidate === state.language) ?? 'en';
    qualification = {
      status: state.status,
      sentiment: state.sentiment,
      confidence: state.confidence,
      language,
      summary: state.summary,
      brief: buildBrief(state, service),
      updatedAt: state.updatedAt.toISOString(),
    };
  }

  return {
    conversation: toConversation(row),
    messages: newest.reverse().map(({ message, authorName }): ConversationMessage => ({
      id: message.id,
      direction: message.direction,
      author: message.author,
      authorName,
      body: message.body,
      purpose: message.purpose,
      status: message.status,
      blockedReason: message.blockedReason,
      createdAt: message.createdAt.toISOString(),
    })),
    qualification,
    lead: conversation.leadId ? await findLeadIn(tx, tenantId, conversation.leadId) : null,
  };
}

export async function getConversation(
  deps: MessagingDeps,
  actor: TenantActor,
  conversationId: string,
): Promise<ConversationDetail> {
  return withTenant(deps.db, actor.tenantId, async (tx) =>
    loadDetail(tx, actor.tenantId, await readConversation(tx, actor.tenantId, conversationId)),
  );
}

export async function getInboxCounts(
  deps: MessagingDeps,
  actor: TenantActor,
): Promise<{ open: number; needsReview: number; unread: number }> {
  const [row] = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({
        open: sql<number>`count(*)::int`,
        needsReview: sql<number>`count(*) filter (where ${conversations.needsReview})::int`,
        unread: sql<number>`count(*) filter (where ${gt(conversations.unreadCount, 0)})::int`,
      })
      .from(conversations)
      .where(and(eq(conversations.tenantId, actor.tenantId), eq(conversations.status, 'open'))),
  );
  return row ?? { open: 0, needsReview: 0, unread: 0 };
}

// ---- Acting ----

/** Runs one change to a conversation under its lock and returns the conversation afterwards. */
async function change(
  deps: MessagingDeps,
  actor: TenantActor,
  conversationId: string,
  apply: (tx: Tx, row: Row, now: Date) => Promise<void>,
): Promise<ConversationDetail> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    // The same lock the assistant takes, so a person and the assistant never act at once.
    await lockKey(tx, `conversation:${conversationId}`);
    const row = await readConversation(tx, actor.tenantId, conversationId);
    await apply(tx, row, clock(deps));
    return loadDetail(
      tx,
      actor.tenantId,
      await readConversation(tx, actor.tenantId, conversationId),
    );
  });
}

async function noteTakeover(tx: Tx, actor: TenantActor, row: Row, now: Date): Promise<void> {
  await tx.insert(timelineEvents).values({
    id: newId(),
    tenantId: actor.tenantId,
    contactId: row.conversation.contactId,
    leadId: row.conversation.leadId,
    type: 'person_took_over',
    actorUserId: actor.userId,
    data: {},
    createdAt: now,
  });
  await tx
    .update(qualificationStates)
    .set({ status: 'handed_over', updatedAt: now })
    .where(
      and(
        eq(qualificationStates.tenantId, actor.tenantId),
        eq(qualificationStates.conversationId, row.conversation.id),
        eq(qualificationStates.status, 'collecting'),
      ),
    );
}

/**
 * A team member writes to the customer. Writing takes the conversation over: from this moment
 * the assistant sends nothing in it until someone hands it back.
 */
export async function sendStaffMessage(
  deps: MessagingDeps,
  actor: TenantActor,
  conversationId: string,
  body: string,
): Promise<ConversationDetail> {
  return change(deps, actor, conversationId, async (tx, row, now) => {
    const conversation = row.conversation;
    if (conversation.status === 'closed') {
      throw ruleViolation('Reopen the conversation before writing in it');
    }
    const tookOver = conversation.aiMode === 'active';
    await tx
      .update(conversations)
      .set({
        aiMode: 'human',
        needsReview: false,
        reviewReason: null,
        unreadCount: 0,
        assignedMembershipId: conversation.assignedMembershipId ?? actor.membershipId,
      })
      .where(and(eq(conversations.tenantId, actor.tenantId), eq(conversations.id, conversationId)));
    if (tookOver) await noteTakeover(tx, actor, row, now);
    const sent = await sendInConversation(
      deps,
      tx,
      actor.tenantId,
      conversation,
      {
        body,
        purpose: 'conversation',
        author: 'staff',
        authorMembershipId: actor.membershipId,
        idempotencyKey: `staff:${newId()}`,
        triggeredAt: now,
      },
      now,
    );
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'conversation.message_sent',
      targetType: 'conversation',
      targetId: conversationId,
      metadata: { messageId: sent.messageId, status: sent.status, tookOver },
    });
  });
}

/** Take over (`human`), pause, or hand the conversation back to the assistant (`active`). */
export async function setAiMode(
  deps: MessagingDeps,
  actor: TenantActor,
  conversationId: string,
  mode: AiMode,
): Promise<ConversationDetail> {
  return change(deps, actor, conversationId, async (tx, row, now) => {
    const before = row.conversation.aiMode;
    if (before === mode) return;
    await tx
      .update(conversations)
      .set({
        aiMode: mode,
        // Taking over or handing back answers the request for a person to look.
        ...(mode === 'paused' ? {} : { needsReview: false, reviewReason: null }),
        ...(mode === 'human'
          ? { assignedMembershipId: row.conversation.assignedMembershipId ?? actor.membershipId }
          : {}),
      })
      .where(and(eq(conversations.tenantId, actor.tenantId), eq(conversations.id, conversationId)));
    if (mode === 'human') await noteTakeover(tx, actor, row, now);
    if (mode === 'active') {
      await ensureState(tx, actor.tenantId, conversationId, now);
      await tx
        .update(qualificationStates)
        .set({ status: 'collecting', misunderstandings: 0, updatedAt: now })
        .where(
          and(
            eq(qualificationStates.tenantId, actor.tenantId),
            eq(qualificationStates.conversationId, conversationId),
            eq(qualificationStates.status, 'handed_over'),
          ),
        );
    }
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'conversation.ai_mode_changed',
      targetType: 'conversation',
      targetId: conversationId,
      metadata: { from: before, to: mode },
    });
  });
}

export async function assignConversation(
  deps: MessagingDeps,
  actor: TenantActor,
  conversationId: string,
  membershipId: string | null,
): Promise<ConversationDetail> {
  return change(deps, actor, conversationId, async (tx, row) => {
    const before = row.conversation.assignedMembershipId;
    if (before === membershipId) return;
    if (membershipId) {
      const [member] = await tx
        .select({ role: memberships.role, status: memberships.status })
        .from(memberships)
        .where(and(eq(memberships.tenantId, actor.tenantId), eq(memberships.id, membershipId)))
        .limit(1);
      if (!member) throw notFound('Team member');
      if (member.status !== 'active' || !roleHasPermission(member.role, 'conversations:write')) {
        throw ruleViolation('This team member cannot answer conversations');
      }
    }
    await tx
      .update(conversations)
      .set({ assignedMembershipId: membershipId })
      .where(and(eq(conversations.tenantId, actor.tenantId), eq(conversations.id, conversationId)));
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'conversation.assigned',
      targetType: 'conversation',
      targetId: conversationId,
      metadata: { from: before, to: membershipId },
    });
  });
}

export async function setConversationStatus(
  deps: MessagingDeps,
  actor: TenantActor,
  conversationId: string,
  status: ConversationStatus,
): Promise<ConversationDetail> {
  return change(deps, actor, conversationId, async (tx, row) => {
    if (row.conversation.status === status) return;
    await tx
      .update(conversations)
      .set({
        status,
        ...(status === 'closed' ? { needsReview: false, reviewReason: null, unreadCount: 0 } : {}),
      })
      .where(and(eq(conversations.tenantId, actor.tenantId), eq(conversations.id, conversationId)));
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: status === 'closed' ? 'conversation.closed' : 'conversation.reopened',
      targetType: 'conversation',
      targetId: conversationId,
      metadata: {},
    });
  });
}

/** Clears the unread count once someone has opened the conversation. */
export async function markConversationRead(
  deps: MessagingDeps,
  actor: TenantActor,
  conversationId: string,
): Promise<void> {
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const updated = await tx
      .update(conversations)
      .set({ unreadCount: 0 })
      .where(and(eq(conversations.tenantId, actor.tenantId), eq(conversations.id, conversationId)))
      .returning({ id: conversations.id });
    if (updated.length === 0) throw notFound('Conversation');
  });
}

/** Team members who may be given a conversation. */
export async function listAssignableMembers(
  deps: MessagingDeps,
  actor: TenantActor,
): Promise<Array<{ membershipId: string; name: string }>> {
  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    tx
      .select({ membershipId: memberships.id, name: users.name, role: memberships.role })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.tenantId, actor.tenantId), eq(memberships.status, 'active')))
      .orderBy(asc(users.name)),
  );
  return rows
    .filter((row) => roleHasPermission(row.role, 'conversations:write'))
    .map(({ membershipId, name }) => ({ membershipId, name }));
}
