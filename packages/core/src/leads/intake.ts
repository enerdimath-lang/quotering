import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  newId,
  schema,
  sql,
  withScope,
  withTenant,
  type Tx,
} from '@quotering/db';
import {
  EMPTY_UTM,
  HONEYPOT_FIELD,
  MIN_FORM_FILL_MS,
  nameKey,
  type CreateLeadRequest,
  type DuplicateReason,
  type LeadSource,
  type PublicLeadRequest,
  type PublicRequestForm,
  type Utm,
} from '@quotering/shared';
import { notFound } from '../errors';
import { recordAudit } from '../identity/audit';
import { recordOutboundEvent } from '../integrations/events';
import { clock } from '../identity/context';
import type { TenantActor } from '../identity/tenants';
import { checkServiceAreaIn } from '../setup/coverage';
import { readProfileRow, type SetupDeps } from '../setup/profile';

const {
  tenants,
  contacts,
  contactIdentities,
  consentRecords,
  leads,
  timelineEvents,
  duplicateCandidates,
  services,
} = schema;

export type LeadDeps = SetupDeps;

/** Serialises work on one key inside the current transaction. Released at commit or rollback. */
export async function lockKey(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

// ---- Consent wording ----

/** The sentences shown on the public form. The exact text is stored with each answer. */
export function consentWording(businessName: string): { contact: string; marketing: string } {
  return {
    contact: `I agree that ${businessName} may contact me by phone, text message or email about this request.`,
    marketing: `I would also like to receive offers and news from ${businessName}. I can opt out at any time.`,
  };
}

// ---- Matching a request to a contact ----

export interface ContactDetails {
  name: string;
  phone: string | null;
  email: string | null;
  postalCode: string | null;
}

export interface ContactMatch {
  contactId: string;
  /** False when the request was attached to a contact that already existed. */
  created: boolean;
  /** Other contacts that may be the same person. Recorded for review, never merged here. */
  possibleDuplicates: Array<{ contactId: string; reason: DuplicateReason }>;
}

const compactPostal = (value: string) => value.replace(/\s+/g, '').toUpperCase();

/**
 * Finds the contact a request belongs to, or creates one.
 *
 * Certain: the phone number is already known, or the email is known and nothing contradicts it.
 * The request joins that contact.
 * Uncertain: the email is known but the phone number differs, the phone and the email point at
 * two different contacts, or only the name and postal code agree. A contact is chosen or created
 * without touching the other one, and the pair is put forward for a person to review.
 */
export async function matchContact(
  tx: Tx,
  tenantId: string,
  details: ContactDetails,
  now: Date,
): Promise<ContactMatch> {
  const wanted: Array<{ kind: 'phone' | 'email'; value: string }> = [];
  if (details.phone) wanted.push({ kind: 'phone', value: details.phone });
  if (details.email) wanted.push({ kind: 'email', value: details.email });

  // Two requests with the same phone number or email arriving together must not both conclude
  // that the contact is new. Locks are taken in a fixed order so they cannot deadlock.
  for (const identity of [...wanted].sort((a, b) => a.kind.localeCompare(b.kind))) {
    await lockKey(tx, `contact:${tenantId}:${identity.kind}:${identity.value}`);
  }

  const known =
    wanted.length === 0
      ? []
      : await tx
          .select({
            contactId: contactIdentities.contactId,
            kind: contactIdentities.kind,
            value: contactIdentities.value,
          })
          .from(contactIdentities)
          .innerJoin(
            contacts,
            and(eq(contacts.tenantId, tenantId), eq(contacts.id, contactIdentities.contactId)),
          )
          .where(
            and(
              eq(contactIdentities.tenantId, tenantId),
              isNull(contacts.mergedIntoId),
              inArray(
                contactIdentities.value,
                wanted.map((identity) => identity.value),
              ),
            ),
          )
          .orderBy(asc(contacts.createdAt), asc(contacts.id));

  const byPhone = [...new Set(known.filter((row) => row.kind === 'phone').map((r) => r.contactId))];
  const byEmail = [...new Set(known.filter((row) => row.kind === 'email').map((r) => r.contactId))];

  let contactId: string | null = null;
  const possibleDuplicates: ContactMatch['possibleDuplicates'] = [];

  if (byPhone[0]) {
    contactId = byPhone[0];
    for (const other of byEmail.filter((id) => id !== contactId)) {
      possibleDuplicates.push({ contactId: other, reason: 'phone_and_email_disagree' });
    }
  } else if (byEmail[0]) {
    const candidate = byEmail[0];
    const [hasPhone] = details.phone
      ? await tx
          .select({ id: contactIdentities.id })
          .from(contactIdentities)
          .where(
            and(
              eq(contactIdentities.tenantId, tenantId),
              eq(contactIdentities.contactId, candidate),
              eq(contactIdentities.kind, 'phone'),
            ),
          )
          .limit(1)
      : [];
    if (hasPhone) {
      // Same email, but a phone number this contact does not have. It may be a relative or a
      // shared office mailbox: keep them apart until someone has looked.
      for (const other of byEmail) {
        possibleDuplicates.push({ contactId: other, reason: 'same_email_different_phone' });
      }
    } else {
      contactId = candidate;
    }
  }

  const created = contactId === null;
  if (contactId === null) {
    contactId = newId();
    const key = nameKey(details.name);
    if (possibleDuplicates.length === 0 && details.postalCode && key.length >= 3) {
      const sameName = await tx
        .selectDistinct({ id: contacts.id })
        .from(contacts)
        .innerJoin(leads, and(eq(leads.tenantId, tenantId), eq(leads.contactId, contacts.id)))
        .where(
          and(
            eq(contacts.tenantId, tenantId),
            eq(contacts.nameKey, key),
            isNull(contacts.mergedIntoId),
            sql`upper(replace(${leads.postalCode}, ' ', '')) = ${compactPostal(details.postalCode)}`,
          ),
        )
        .limit(3);
      for (const row of sameName) {
        possibleDuplicates.push({ contactId: row.id, reason: 'same_name_and_postal_code' });
      }
    }
    await tx.insert(contacts).values({
      id: contactId,
      tenantId,
      name: details.name,
      nameKey: key,
      createdAt: now,
      updatedAt: now,
    });
  }

  if (wanted.length > 0) {
    await tx
      .insert(contactIdentities)
      .values(
        wanted.map((identity) => ({
          id: newId(),
          tenantId,
          contactId,
          kind: identity.kind,
          value: identity.value,
          createdAt: now,
        })),
      )
      .onConflictDoNothing();
  }

  for (const duplicate of possibleDuplicates) {
    const [a, b] = [contactId, duplicate.contactId].sort() as [string, string];
    // A pair that was already reviewed and dismissed is not raised again.
    await tx
      .insert(duplicateCandidates)
      .values({
        id: newId(),
        tenantId,
        contactAId: a,
        contactBId: b,
        reason: duplicate.reason,
        createdAt: now,
      })
      .onConflictDoNothing();
  }

  return { contactId, created, possibleDuplicates };
}

// ---- Creating a lead ----

export interface NewLead extends ContactDetails {
  source: LeadSource;
  serviceId: string | null;
  message: string | null;
  referredBy: string | null;
  utm: Utm;
  referrer: string | null;
  landingPage: string | null;
  idempotencyKey: string | null;
  /** Answers given with this request. Null means the question was not asked. */
  consent: {
    contact: boolean | null;
    marketing: boolean | null;
    source: string;
    wording?: { contact: string; marketing: string };
  };
  actorUserId: string | null;
}

export interface CreatedLead {
  leadId: string;
  contactId: string;
  /** False when the same idempotency key had already created this lead. */
  created: boolean;
}

/**
 * Creates the contact (or finds it), the lead, its first timeline entry and the consent answers,
 * all in the caller's transaction: either everything about a request exists or nothing does.
 */
export async function createLeadIn(
  tx: Tx,
  tenantId: string,
  input: NewLead,
  now: Date,
): Promise<CreatedLead> {
  if (input.idempotencyKey) {
    await lockKey(tx, `lead-key:${tenantId}:${input.idempotencyKey}`);
    const [existing] = await tx
      .select({ id: leads.id, contactId: leads.contactId })
      .from(leads)
      .where(and(eq(leads.tenantId, tenantId), eq(leads.idempotencyKey, input.idempotencyKey)))
      .limit(1);
    if (existing) return { leadId: existing.id, contactId: existing.contactId, created: false };
  }

  const match = await matchContact(tx, tenantId, input, now);
  const profile = await readProfileRow(tx, tenantId);

  let inServiceArea: boolean | null = null;
  if (input.postalCode) {
    const area = await checkServiceAreaIn(tx, tenantId, { postalCode: input.postalCode });
    if (area.covered) inServiceArea = true;
    else if (area.reason === 'outside') inServiceArea = false;
  }

  const leadId = newId();
  await tx.insert(leads).values({
    id: leadId,
    tenantId,
    contactId: match.contactId,
    serviceId: input.serviceId,
    source: input.source,
    message: input.message,
    postalCode: input.postalCode,
    inServiceArea,
    referredBy: input.referredBy,
    utm: input.utm,
    referrer: input.referrer,
    landingPage: input.landingPage,
    isTest: (profile?.mode ?? 'test') !== 'live',
    idempotencyKey: input.idempotencyKey,
    createdAt: now,
    updatedAt: now,
  });

  await tx.insert(timelineEvents).values({
    id: newId(),
    tenantId,
    contactId: match.contactId,
    leadId,
    type: 'lead_created',
    actorUserId: input.actorUserId,
    data: {
      source: input.source,
      nameGiven: input.name,
      contact: match.created ? 'new' : 'existing',
      possibleDuplicates: match.possibleDuplicates.length,
    },
    createdAt: now,
  });

  const answers = (['contact', 'marketing'] as const).flatMap((purpose) => {
    const granted = input.consent[purpose];
    // "No" to an optional question that was never a "yes" is not worth a row; a refusal of the
    // contact question cannot reach here, because the form requires it.
    return granted === true
      ? [
          {
            id: newId(),
            tenantId,
            contactId: match.contactId,
            purpose,
            granted,
            source: input.consent.source,
            wording: input.consent.wording?.[purpose] ?? null,
            recordedByUserId: input.actorUserId,
            createdAt: now,
          },
        ]
      : [];
  });
  if (answers.length > 0) await tx.insert(consentRecords).values(answers);

  await recordOutboundEvent(tx, {
    tenantId,
    type: 'lead.created',
    entityId: leadId,
    data: {
      leadId,
      source: input.source,
      status: 'new',
      test: (profile?.mode ?? 'test') !== 'live',
    },
    now,
  });

  await recordAudit(tx, {
    tenantId,
    actorUserId: input.actorUserId,
    action: input.actorUserId ? 'lead.created' : 'lead.received',
    targetType: 'lead',
    targetId: leadId,
    metadata: { source: input.source, contact: match.created ? 'new' : 'existing' },
  });

  return { leadId, contactId: match.contactId, created: true };
}

// ---- The public request form ----

export interface PublicTenant {
  id: string;
  name: string;
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;

/** The active business a public page belongs to, by the slug in its address. */
export async function findPublicTenant(deps: LeadDeps, slug: string): Promise<PublicTenant | null> {
  if (!SLUG.test(slug)) return null;
  const [tenant] = await withScope(deps.db, { publicSlug: slug }, (tx) =>
    tx
      .select({ id: tenants.id, name: tenants.name })
      .from(tenants)
      .where(and(eq(tenants.slug, slug), eq(tenants.status, 'active')))
      .limit(1),
  );
  return tenant ?? null;
}

export async function getPublicRequestForm(
  deps: LeadDeps,
  slug: string,
): Promise<PublicRequestForm> {
  const tenant = await findPublicTenant(deps, slug);
  if (!tenant) throw notFound('Page');
  return withTenant(deps.db, tenant.id, async (tx) => {
    const profile = await readProfileRow(tx, tenant.id);
    const offered = await tx
      .select({ key: services.key, name: services.name })
      .from(services)
      .where(and(eq(services.tenantId, tenant.id), eq(services.active, true)))
      .orderBy(asc(services.sortOrder), asc(services.name));
    const wording = consentWording(tenant.name);
    return {
      businessName: tenant.name,
      country: profile?.country ?? null,
      services: offered,
      consentText: wording.contact,
      marketingConsentText: wording.marketing,
    };
  });
}

export type PublicSubmission =
  { stored: true; created: boolean } | { stored: false; reason: 'bot' };

/** True when a submission shows the marks of an automated sender. */
export function looksAutomated(
  input: Pick<PublicLeadRequest, 'elapsedMs'> & { [HONEYPOT_FIELD]: string },
) {
  return input[HONEYPOT_FIELD].trim() !== '' || input.elapsedMs < MIN_FORM_FILL_MS;
}

/**
 * Stores a request sent from the public form. A submission that looks automated is dropped and
 * nothing about it is stored; the caller answers both cases the same way, so a bot learns nothing.
 */
export async function submitPublicRequest(
  deps: LeadDeps,
  slug: string,
  input: PublicLeadRequest,
): Promise<PublicSubmission> {
  const tenant = await findPublicTenant(deps, slug);
  if (!tenant) throw notFound('Page');
  if (looksAutomated(input)) return { stored: false, reason: 'bot' };

  const now = clock(deps);
  return withTenant(deps.db, tenant.id, async (tx) => {
    let serviceId: string | null = null;
    if (input.serviceKey) {
      // An unknown or withdrawn service must not cost the business the request.
      const [service] = await tx
        .select({ id: services.id })
        .from(services)
        .where(
          and(
            eq(services.tenantId, tenant.id),
            eq(services.key, input.serviceKey),
            eq(services.active, true),
          ),
        )
        .limit(1);
      serviceId = service?.id ?? null;
    }
    const result = await createLeadIn(
      tx,
      tenant.id,
      {
        name: input.name,
        phone: input.phone,
        email: input.email,
        postalCode: input.postalCode,
        source: input.referredBy ? 'referral' : 'web_form',
        serviceId,
        message: input.message,
        referredBy: input.referredBy,
        utm: input.utm,
        referrer: input.referrer,
        landingPage: input.landingPage,
        idempotencyKey: input.idempotencyKey,
        consent: {
          contact: true,
          marketing: input.marketingConsent,
          source: 'web_form',
          wording: consentWording(tenant.name),
        },
        actorUserId: null,
      },
      now,
    );
    return { stored: true as const, created: result.created };
  });
}

// ---- Adding a lead by hand ----

export async function createLead(
  deps: LeadDeps,
  actor: TenantActor,
  input: CreateLeadRequest,
): Promise<CreatedLead> {
  const now = clock(deps);
  return withTenant(deps.db, actor.tenantId, async (tx) => {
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
        source: input.source,
        serviceId: input.serviceId,
        message: input.message,
        referredBy: input.referredBy,
        utm: EMPTY_UTM,
        referrer: null,
        landingPage: null,
        idempotencyKey: null,
        consent: { contact: input.consent ? true : null, marketing: null, source: 'staff' },
        actorUserId: actor.userId,
      },
      now,
    );
  });
}
