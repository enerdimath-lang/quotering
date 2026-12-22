import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  newId,
  or,
  schema,
  sql,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  CONSENT_METHOD_LABELS,
  decodeCursor,
  encodeCursor,
  OPEN_LEAD_STATUSES,
  LEAD_STATUSES,
  roleHasPermission,
  type ConsentMethod,
  type Contact,
  type Duplicate,
  type Lead,
  type LeadCounts,
  type LeadDetail,
  type LeadListQuery,
  type LeadStatus,
  type TimelineEvent,
} from '@quotering/shared';
import { z } from 'zod';
import { badRequest, notFound, ruleViolation } from '../errors';
import { recordAudit } from '../identity/audit';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import type { LeadDeps } from './intake';

const {
  contacts,
  contactIdentities,
  consentRecords,
  leads,
  timelineEvents,
  duplicateCandidates,
  services,
  memberships,
  users,
} = schema;

const cursorSchema = z.object({ t: z.iso.datetime(), id: z.uuid() });
const TIMELINE_LIMIT = 200;

// ---- Reading ----

const leadColumns = {
  lead: leads,
  contactName: contacts.name,
  serviceName: services.name,
  assignedName: users.name,
};

type LeadRow = {
  lead: typeof leads.$inferSelect;
  contactName: string;
  serviceName: string | null;
  assignedName: string | null;
};

const toLead = ({ lead, contactName, serviceName, assignedName }: LeadRow): Lead => ({
  id: lead.id,
  contactId: lead.contactId,
  contactName,
  status: lead.status,
  source: lead.source,
  serviceId: lead.serviceId,
  serviceName,
  message: lead.message,
  postalCode: lead.postalCode,
  inServiceArea: lead.inServiceArea,
  assignedMembershipId: lead.assignedMembershipId,
  assignedName,
  lostReason: lead.lostReason,
  referredBy: lead.referredBy,
  utm: lead.utm,
  referrer: lead.referrer,
  landingPage: lead.landingPage,
  isTest: lead.isTest,
  createdAt: lead.createdAt.toISOString(),
  updatedAt: lead.updatedAt.toISOString(),
});

/** Leads joined with the names shown beside them. Every join repeats the tenant condition. */
function selectLeads(tx: Tx, tenantId: string) {
  return tx
    .select(leadColumns)
    .from(leads)
    .innerJoin(contacts, and(eq(contacts.tenantId, tenantId), eq(contacts.id, leads.contactId)))
    .leftJoin(services, and(eq(services.tenantId, tenantId), eq(services.id, leads.serviceId)))
    .leftJoin(
      memberships,
      and(eq(memberships.tenantId, tenantId), eq(memberships.id, leads.assignedMembershipId)),
    )
    .leftJoin(users, eq(users.id, memberships.userId));
}

/** Makes typed text safe inside a LIKE pattern: it is matched as text, never as a pattern. */
const likeText = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`);

export async function listLeads(
  deps: LeadDeps,
  actor: TenantActor,
  query: LeadListQuery,
): Promise<{ items: Lead[]; nextCursor: string | null }> {
  const cursor = query.cursor ? decodeCursor(query.cursor, cursorSchema) : null;
  if (query.cursor && !cursor) throw badRequest('The cursor is not valid');

  const conditions = [eq(leads.tenantId, actor.tenantId)];
  if (query.status) conditions.push(eq(leads.status, query.status));
  if (query.source) conditions.push(eq(leads.source, query.source));
  if (query.assigned === 'unassigned') conditions.push(isNull(leads.assignedMembershipId));
  else if (query.assigned === 'me') {
    conditions.push(eq(leads.assignedMembershipId, actor.membershipId));
  } else if (query.assigned) conditions.push(eq(leads.assignedMembershipId, query.assigned));

  if (query.q) {
    const pattern = `%${likeText(query.q)}%`;
    const digits = /^[+\d\s().-]+$/.test(query.q) ? query.q.replace(/\D/g, '') : '';
    const identityPattern = digits.length >= 3 ? `%${digits}%` : pattern;
    const search = or(
      sql`${contacts.name} ilike ${pattern}`,
      sql`exists (
        select 1 from contact_identities ci
         where ci.tenant_id = ${actor.tenantId}
           and ci.contact_id = ${leads.contactId}
           and ci.value ilike ${identityPattern})`,
    );
    if (search) conditions.push(search);
  }
  if (cursor) {
    const after = or(
      sql`${leads.createdAt} < ${cursor.t}::timestamptz`,
      and(
        sql`${leads.createdAt} = ${cursor.t}::timestamptz`,
        sql`${leads.id} < ${cursor.id}::uuid`,
      ),
    );
    if (after) conditions.push(after);
  }

  const rows = await withTenant(deps.db, actor.tenantId, (tx) =>
    selectLeads(tx, actor.tenantId)
      .where(and(...conditions))
      .orderBy(desc(leads.createdAt), desc(leads.id))
      .limit(query.limit + 1),
  );
  const hasMore = rows.length > query.limit;
  const visible = hasMore ? rows.slice(0, query.limit) : rows;
  const last = visible.at(-1);
  return {
    items: visible.map(toLead),
    nextCursor:
      hasMore && last
        ? encodeCursor({ t: last.lead.createdAt.toISOString(), id: last.lead.id })
        : null,
  };
}

/** Contact details with phone numbers, emails and the current answer for each consent purpose. */
export async function loadContacts(
  tx: Tx,
  tenantId: string,
  contactIds: string[],
): Promise<Map<string, Contact>> {
  const result = new Map<string, Contact>();
  if (contactIds.length === 0) return result;
  const rows = await tx
    .select()
    .from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), inArray(contacts.id, contactIds)));
  for (const row of rows) {
    result.set(row.id, {
      id: row.id,
      name: row.name,
      phones: [],
      emails: [],
      consents: [],
      createdAt: row.createdAt.toISOString(),
    });
  }
  const identities = await tx
    .select()
    .from(contactIdentities)
    .where(
      and(
        eq(contactIdentities.tenantId, tenantId),
        inArray(contactIdentities.contactId, contactIds),
      ),
    )
    .orderBy(contactIdentities.createdAt);
  for (const identity of identities) {
    const contact = result.get(identity.contactId);
    if (!contact) continue;
    (identity.kind === 'phone' ? contact.phones : contact.emails).push(identity.value);
  }
  const answers = await tx
    .select()
    .from(consentRecords)
    .where(
      and(eq(consentRecords.tenantId, tenantId), inArray(consentRecords.contactId, contactIds)),
    )
    .orderBy(desc(consentRecords.createdAt), desc(consentRecords.id));
  for (const answer of answers) {
    const contact = result.get(answer.contactId);
    // Newest first: the first answer seen for a purpose is the current one.
    if (!contact || contact.consents.some((c) => c.purpose === answer.purpose)) continue;
    contact.consents.push({
      purpose: answer.purpose,
      granted: answer.granted,
      source: answer.source,
      recordedAt: answer.createdAt.toISOString(),
    });
  }
  return result;
}

/** Pending duplicate pairs, optionally only those involving one contact. */
export async function loadDuplicates(
  tx: Tx,
  tenantId: string,
  contactId?: string,
): Promise<Duplicate[]> {
  const pairs = await tx
    .select()
    .from(duplicateCandidates)
    .where(
      and(
        eq(duplicateCandidates.tenantId, tenantId),
        eq(duplicateCandidates.status, 'pending'),
        contactId
          ? or(
              eq(duplicateCandidates.contactAId, contactId),
              eq(duplicateCandidates.contactBId, contactId),
            )
          : undefined,
      ),
    )
    .orderBy(desc(duplicateCandidates.createdAt), desc(duplicateCandidates.id))
    .limit(100);
  if (pairs.length === 0) return [];
  const ids = [...new Set(pairs.flatMap((pair) => [pair.contactAId, pair.contactBId]))];
  const people = await loadContacts(tx, tenantId, ids);
  const counts = await tx
    .select({ contactId: leads.contactId, count: sql<number>`count(*)::int` })
    .from(leads)
    .where(and(eq(leads.tenantId, tenantId), inArray(leads.contactId, ids)))
    .groupBy(leads.contactId);
  const leadCount = new Map(counts.map((row) => [row.contactId, row.count]));
  return pairs.flatMap((pair) => {
    const a = people.get(pair.contactAId);
    const b = people.get(pair.contactBId);
    if (!a || !b) return [];
    return [
      {
        id: pair.id,
        reason: pair.reason,
        createdAt: pair.createdAt.toISOString(),
        contacts: [
          { ...a, leadCount: leadCount.get(a.id) ?? 0 },
          { ...b, leadCount: leadCount.get(b.id) ?? 0 },
        ],
      },
    ];
  });
}

async function readLead(tx: Tx, tenantId: string, leadId: string): Promise<LeadRow> {
  const [row] = await selectLeads(tx, tenantId)
    .where(and(eq(leads.tenantId, tenantId), eq(leads.id, leadId)))
    .limit(1);
  if (!row) throw notFound('Lead');
  return row;
}

export async function getLead(
  deps: LeadDeps,
  actor: TenantActor,
  leadId: string,
): Promise<LeadDetail> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const row = await readLead(tx, actor.tenantId, leadId);
    const contact = (await loadContacts(tx, actor.tenantId, [row.lead.contactId])).get(
      row.lead.contactId,
    );
    if (!contact) throw notFound('Lead');

    const events = await tx
      .select({ event: timelineEvents, actorName: users.name })
      .from(timelineEvents)
      .leftJoin(users, eq(users.id, timelineEvents.actorUserId))
      .where(
        and(
          eq(timelineEvents.tenantId, actor.tenantId),
          eq(timelineEvents.contactId, row.lead.contactId),
        ),
      )
      .orderBy(desc(timelineEvents.createdAt), desc(timelineEvents.id))
      .limit(TIMELINE_LIMIT);
    const timeline: TimelineEvent[] = events.map(({ event, actorName }) => ({
      id: event.id,
      leadId: event.leadId,
      type: event.type,
      actorName,
      data: event.data,
      createdAt: event.createdAt.toISOString(),
    }));

    const others = await selectLeads(tx, actor.tenantId)
      .where(
        and(
          eq(leads.tenantId, actor.tenantId),
          eq(leads.contactId, row.lead.contactId),
          ne(leads.id, leadId),
        ),
      )
      .orderBy(desc(leads.createdAt))
      .limit(20);

    return {
      lead: toLead(row),
      contact,
      timeline,
      otherLeads: others.map(toLead),
      duplicates: await loadDuplicates(tx, actor.tenantId, row.lead.contactId),
    };
  });
}

export async function getLeadCounts(deps: LeadDeps, actor: TenantActor): Promise<LeadCounts> {
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const rows = await tx
      .select({
        status: leads.status,
        count: sql<number>`count(*)::int`,
        unassigned: sql<number>`count(*) filter (where ${leads.assignedMembershipId} is null)::int`,
      })
      .from(leads)
      .where(eq(leads.tenantId, actor.tenantId))
      .groupBy(leads.status);
    const byStatus = Object.fromEntries(LEAD_STATUSES.map((status) => [status, 0])) as Record<
      LeadStatus,
      number
    >;
    let unassignedOpen = 0;
    for (const row of rows) {
      byStatus[row.status] = row.count;
      if (OPEN_LEAD_STATUSES.includes(row.status)) unassignedOpen += row.unassigned;
    }
    const [pending] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(duplicateCandidates)
      .where(
        and(
          eq(duplicateCandidates.tenantId, actor.tenantId),
          eq(duplicateCandidates.status, 'pending'),
        ),
      );
    return { byStatus, unassignedOpen, pendingDuplicates: pending?.count ?? 0 };
  });
}

// ---- Changing ----

export async function updateLeadStatus(
  deps: LeadDeps,
  actor: TenantActor,
  leadId: string,
  input: { status: LeadStatus; lostReason: string | null },
): Promise<Lead> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const before = await readLead(tx, actor.tenantId, leadId);
    const lostReason = input.status === 'lost' ? input.lostReason : null;
    if (before.lead.status === input.status && before.lead.lostReason === lostReason) {
      return toLead(before);
    }
    await tx
      .update(leads)
      .set({ status: input.status, lostReason, updatedAt: now })
      .where(and(eq(leads.tenantId, actor.tenantId), eq(leads.id, leadId)));
    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId: actor.tenantId,
      contactId: before.lead.contactId,
      leadId,
      type: 'status_changed',
      actorUserId: actor.userId,
      data: { from: before.lead.status, to: input.status, ...(lostReason ? { lostReason } : {}) },
      createdAt: now,
    });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'lead.status_changed',
      targetType: 'lead',
      targetId: leadId,
      metadata: { from: before.lead.status, to: input.status },
    });
    return toLead(await readLead(tx, actor.tenantId, leadId));
  });
}

export async function assignLead(
  deps: LeadDeps,
  actor: TenantActor,
  leadId: string,
  membershipId: string | null,
): Promise<Lead> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const before = await readLead(tx, actor.tenantId, leadId);
    if (before.lead.assignedMembershipId === membershipId) return toLead(before);

    let assigneeName: string | null = null;
    if (membershipId) {
      const [member] = await tx
        .select({ role: memberships.role, status: memberships.status, name: users.name })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(and(eq(memberships.tenantId, actor.tenantId), eq(memberships.id, membershipId)))
        .limit(1);
      if (!member) throw notFound('Team member');
      if (member.status !== 'active' || !roleHasPermission(member.role, 'leads:write')) {
        throw ruleViolation('This team member cannot work on leads');
      }
      assigneeName = member.name;
    }
    await tx
      .update(leads)
      .set({ assignedMembershipId: membershipId, updatedAt: now })
      .where(and(eq(leads.tenantId, actor.tenantId), eq(leads.id, leadId)));
    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId: actor.tenantId,
      contactId: before.lead.contactId,
      leadId,
      type: 'assigned',
      actorUserId: actor.userId,
      data: { to: assigneeName },
      createdAt: now,
    });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'lead.assigned',
      targetType: 'lead',
      targetId: leadId,
      metadata: { from: before.lead.assignedMembershipId, to: membershipId },
    });
    return toLead(await readLead(tx, actor.tenantId, leadId));
  });
}

/**
 * Staff record what the customer told them about messages on their request. The latest answer
 * counts. It does not undo a STOP: only the customer can, by texting START.
 */
export async function recordContactConsent(
  deps: LeadDeps,
  actor: TenantActor,
  leadId: string,
  input: { granted: boolean; method: ConsentMethod },
): Promise<LeadDetail> {
  const now = clock(deps);
  await withTenant(deps.db, actor.tenantId, async (tx) => {
    const { lead } = await readLead(tx, actor.tenantId, leadId);
    const how = CONSENT_METHOD_LABELS[input.method].toLowerCase();
    await tx.insert(consentRecords).values({
      id: newId(),
      tenantId: actor.tenantId,
      contactId: lead.contactId,
      purpose: 'contact',
      granted: input.granted,
      source: 'staff',
      wording: input.granted
        ? `Agreed to phone calls, texts and emails about their request (${how}), recorded by staff.`
        : `Asked not to be messaged about their request (${how}), recorded by staff.`,
      recordedByUserId: actor.userId,
      createdAt: now,
    });
    await tx.insert(timelineEvents).values({
      id: newId(),
      tenantId: actor.tenantId,
      contactId: lead.contactId,
      leadId,
      type: 'consent_recorded',
      actorUserId: actor.userId,
      data: { granted: input.granted, method: input.method },
      createdAt: now,
    });
    await recordAudit(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      action: 'consent.recorded',
      targetType: 'contact',
      targetId: lead.contactId,
      metadata: { purpose: 'contact', granted: input.granted, method: input.method },
    });
  });
  return getLead(deps, actor, leadId);
}

export async function addLeadNote(
  deps: LeadDeps,
  actor: TenantActor,
  leadId: string,
  text: string,
): Promise<TimelineEvent> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
    const row = await readLead(tx, actor.tenantId, leadId);
    const id = newId();
    await tx.insert(timelineEvents).values({
      id,
      tenantId: actor.tenantId,
      contactId: row.lead.contactId,
      leadId,
      type: 'note_added',
      actorUserId: actor.userId,
      data: { text },
      createdAt: now,
    });
    const [author] = await tx
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, actor.userId));
    return {
      id,
      leadId,
      type: 'note_added',
      actorName: author?.name ?? null,
      data: { text },
      createdAt: now.toISOString(),
    };
  });
}

/** One lead as the lists show it, inside an open transaction, or null when it is not there. */
export async function findLeadIn(tx: Tx, tenantId: string, leadId: string): Promise<Lead | null> {
  const [row] = await selectLeads(tx, tenantId)
    .where(and(eq(leads.tenantId, tenantId), eq(leads.id, leadId)))
    .limit(1);
  return row ? toLead(row) : null;
}
