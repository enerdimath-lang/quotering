# Implementation roadmap

Each phase has one branch, stacked on the previous one ([ADR-0008](../adr/0008-git-and-phases.md)). A phase is done when
its acceptance criteria hold and `npm run check` (lint, typecheck, tests, build) passes. Results go in
[PHASE_LOG.md](PHASE_LOG.md); feature status goes in [FEATURE_TRACEABILITY.md](../FEATURE_TRACEABILITY.md).

Rules that apply to every phase:

- Every new tenant-owned table gets row-level security and a test proving a second tenant cannot read, change, list or
  delete its rows.
- Every protected route declares a permission and has a test for a role that lacks it.
- External providers are reached only through an adapter with a mock. No live call is made without credentials and an
  explicit setting.
- No invented numbers in the product: dashboards show real data or an empty state.

## Phase 0: discovery and architecture

Branch `main`. Commit `docs: phase 0 discovery, architecture and roadmap`.

Delivered: [PHASE_0_REPORT.md](PHASE_0_REPORT.md), [ARCHITECTURE.md](../ARCHITECTURE.md), ADRs 0001–0008, this roadmap, the
traceability file, `README.md`, `.gitignore`.

## Phase 1: foundation

Branch `feature/phase-01-foundation`. Commit `chore(platform): establish monorepo foundation`.

Scope: npm workspaces; strict TypeScript; ESLint with import boundaries; Prettier; `packages/shared`, `packages/db`,
`packages/core`, `packages/ui`; `apps/api` with health and readiness; `apps/worker` with the job queue; `apps/web`
shell; environment validation; Pino logging with redaction; Drizzle migrations; database setup script; CI workflow.

Acceptance:

- `npm run check` passes on a clean clone after `npm ci` and database setup.
- `GET /healthz` returns 200 without a database; `GET /readyz` returns 503 when the database is unreachable.
- Starting with a missing or malformed required variable fails with a message naming the variable and no secret values.
- A log line containing a phone number, email, token or message body shows it redacted (tested).
- The application role cannot bypass row-level security (tested against a probe table).
- A job enqueued by the API is processed by the worker; a failing job retries and then lands in the dead-letter queue (tested).
- The web shell renders, is keyboard navigable and passes an automated accessibility check.

## Phase 2: identity, tenants, users, permissions

Branch `feature/phase-02-identity`. Commit `feat(auth): add tenant-aware authentication and roles`.

Scope: registration with business creation, sign-in, sign-out, sessions, email verification and password reset (mail
through an adapter with a development outbox), invitations, roles and the permission matrix, tenant switcher, platform
admin tenant and user lists with suspend, audit events, sign-in and settings screens.

Acceptance:

- A user of tenant A gets 404 for tenant B's resources on every tenant route (tested for read, update, list, delete).
- Each role is tested against the permission matrix: allowed actions succeed, others return 403.
- Sign-in is rate limited and does not reveal whether an email exists.
- Password change revokes other sessions. A suspended tenant's users cannot sign in to it.
- Critical actions (sign-in, failed sign-in, invite, role change, suspend) produce audit events.
- End-to-end test: register, sign out, sign in, invite a teammate, teammate accepts.

Features: ON-01, AD-01, AD-02, AD-03, AD-04, AD-07, AD-08, AD-09.

## Phase 3: onboarding and service templates

Branch `feature/phase-03-onboarding`. Commit `feat(onboarding): add business setup and service templates`.

Scope: business profile and locations; versioned home-services templates as data (roofing, HVAC, plumbing, cleaning);
service catalogue and questions; service areas; hours, holidays, time zone; team members and skills; emergency
contacts and escalation; pricebook structure; AI settings; onboarding progress; test mode and activation checklist.

Acceptance:

- Applying a template creates services and questions for the tenant and records the template version. Re-applying is
  safe and does not duplicate.
- All configuration is schema-validated on write. Invalid hours, overlapping holidays, malformed postal codes and
  negative prices are rejected (tested).
- "Is the business open at time T?" is correct across daylight-saving changes in at least three time zones (tested).
- A technician cannot read pricing settings; an analyst cannot change anything (tested).
- Activation is refused until the checklist is complete; test mode is the default.

Features: ON-02 to ON-12, DB-11 to DB-17 (configuration parts), AD-18 (template data).

## Phase 4: lead capture and management

Branch `feature/phase-04-leads`. Commit `feat(leads): add lead capture, timeline and duplicate review`.

Scope: contacts with identities (phone, email); leads with source and UTM data; timeline events; public request page
with honeypot, timing check and rate limit; internal lead creation; statuses and assignment; duplicate detection with a
review queue and safe merge; list with filter, search and pagination; lead detail.

Acceptance:

- A public submission creates a contact, a lead and a timeline entry in one transaction, with consent recorded.
- Submitting the same form twice with the same idempotency key creates one lead.
- A bot submission (honeypot filled or too fast) is accepted silently and stored nowhere.
- A second lead from the same normalized phone attaches to the existing contact; uncertain matches go to review and are
  never merged automatically.
- Merge keeps both timelines and is audited.
- List filters and search are tenant-scoped and paginated (tested with two tenants).

Features: LC-05, LC-12 to LC-16, MK-01, DB-05, DB-06.

## Phase 5: telephony and missed-call recovery

Branch `feature/phase-05-telephony`. Commit `feat(telephony): add idempotent missed-call recovery`.

Scope: channel-neutral messaging package; Twilio adapter (voice webhook and TwiML forwarding, status callback, SMS
send, inbound SMS, delivery status, WhatsApp through the same adapter behind a flag); mock channel; webhook event
store; phone numbers mapped to tenants; missed-call and after-hours rules; consent, suppression, quiet hours and
country profiles in the send gate; retries; missed-call list and call detail; manual test checklist; compliance notes.

Acceptance:

- A request with a bad Twilio signature is rejected with 403 and stores nothing.
- The same provider event delivered three times creates one call, one lead and one outbound message.
- A missed call inside the rules sends one SMS through the mock; outside the rules (suppressed, quiet hours, channel
  off, tenant in test mode with a non-test number) nothing is sent and the reason is recorded.
- An inbound STOP adds a suppression, confirms once, and blocks later non-essential sends. START removes it.
- Delivery status updates the delivery record without changing the message.
- The tenant is resolved from the called number only.
- Send latency is recorded; no latency is promised.

Features: LC-01 to LC-04, LC-09, LC-10, MR-01 to MR-04, MR-07, MR-08, IN-01, AD-11, AD-12, DB-03.

## Phase 6: inbox, AI conversation, human takeover

Branch `feature/phase-06-inbox-ai`. Commit `feat(inbox): add unified inbox, AI qualification and human takeover`.

Scope: inbox and conversation UI with live updates; AI provider interface with mock and Anthropic adapters; structured
extraction (intent, service, urgency, customer type, missing information, sentiment); dynamic questions from templates;
qualification state and job brief; confidence and review status; takeover, pause, resume, assignment; summary; tool
registry; follow-up rules; web chat intake; configured languages.

Acceptance:

- With the mock provider, a scripted conversation reaches "qualified" with a complete job brief.
- Output that violates the schema is retried once and then sent to review; nothing is acted on.
- Prompt-injection messages do not change tool permissions or reveal configuration (tested).
- A tool call naming another tenant's record is refused (tested).
- Safety phrases trigger escalation and the fixed safe message without calling the model.
- While a human has taken over, the AI sends nothing.
- No real provider call happens unless the key and the explicit setting are present.

Features: LC-06, MR-05, MR-06, MR-09, MR-11, MR-12, AI-01 to AI-15, DB-04, DB-14.

## Phase 7: scheduling and handoff

Branch `feature/phase-07-scheduling`. Commit `feat(booking): add availability, booking and reminders`.

Scope: calendar provider interface; Google Calendar adapter (OAuth, encrypted tokens, connection status); internal
calendar as the default provider; availability from hours, service areas, durations, technician skills and existing
events; booking with a re-check inside the transaction; reschedule and cancel; approval for out-of-policy requests;
reminders through the send gate; no-show tracking; emergency routing; technician brief; calendar view; reconciliation job.

Acceptance:

- Two concurrent bookings for the same slot: exactly one succeeds (tested with parallel requests).
- Slots are correct across daylight-saving changes and for a business and customer in different zones.
- A booking outside hours or area, or without a skilled technician, is refused or sent for approval per settings.
- A calendar failure leaves the appointment in "sync pending" and a retry job; it is never silently lost.
- Reminders respect consent and suppression.

Features: BK-01 to BK-15, IN-06, DB-07, DB-09.

## Phase 8: evidence and pricing

Branch `feature/phase-08-evidence-pricing`. Commit `feat(pricing): add evidence review and deterministic estimates`.

Scope: storage adapter (local and S3-compatible) with signed URLs; upload validation; media from messaging channels;
image quality checks and requests for more photos; vision adapter with uncertain observations; contractor review and
correction; versioned pricing engine (labor, materials, minimum charge, zones, complexity, tax); indicative range or
"needs inspection"; quotes with approval, versions, sending, acceptance, rejection and follow-up; retention controls.

Acceptance:

- The same inputs and rule version always give the same range; changing rules creates a new version and old estimates
  keep theirs (tested).
- Boundary tests: minimum charge, zero quantity, maximum complexity, unknown zone, missing required answer.
- A file with a wrong type, a mismatched signature or an excessive size is refused. URLs expire.
- Observations never contain a diagnosis field; low-quality images produce a request for another photo.
- A quote above the approval threshold cannot be sent without approval.
- Customer-facing text says "indicative" until a quote is approved.

Features: VI-01 to VI-10, PE-01 to PE-14, DB-08, DB-10, DB-13.

## Phase 9: dashboard and analytics

Branch `feature/phase-09-analytics`. Commit `feat(analytics): add operational dashboard and reports`.

Scope: metric definitions in one module with formulas documented; overview dashboard; missed-call recovery, response
time, qualification, booking and quote conversion; pipeline, booked, completed and paid values as separate figures;
lost-lead reasons; CSV export with permission and formula-injection protection; PDF summary; business audit view.

Acceptance:

- Each metric has a unit test from fixture data and a written definition in `docs/METRICS.md`.
- The four money figures are never added together anywhere (tested at the API contract).
- A tenant with no data sees empty states, not zeros dressed as results.
- Export requires the permission, is audited, and escapes cells beginning with `=`, `+`, `-` or `@`.

Features: DB-01, DB-02, AN-01 to AN-08, AN-11 to AN-14.

## Phase 10: CRM/FSM integrations

Branch `feature/phase-10-integrations`. Commit `feat(integrations): add integration framework and first CRM adapter`.

Scope: integration framework (connections, encrypted credentials, capabilities, field mapping, sync records, failure
queue, replay, health); Jobber adapter against its official GraphQL API with OAuth; outbound webhooks with signatures;
public API with scoped API keys; integrations UI.

Acceptance:

- Contract tests with recorded payloads for create and update of clients and requests, token refresh, rate limiting
  and timeouts.
- A failed sync is visible with its reason and can be replayed; replay does not duplicate.
- Credentials are never returned by the API after saving.
- Outbound webhooks are signed and retried; API keys are hashed and tenant-scoped (tested).

Features: IN-02, IN-13, IN-14, IN-15, AD-14. Adapters for IN-03, IN-04, IN-05, IN-07, IN-10 follow the same interface later.

## Phase 11: marketing, reviews, reactivation, payments, attribution

Branch `feature/phase-11-growth`. Commit `feat(growth): add follow-up, reviews, payments and attribution`.

Scope: attribution chain from source to payment; lead-source and campaign reports; estimate follow-up; seasonal and
reactivation campaigns with suppression and frequency caps; review requests after verified completion, sent to every
eligible customer; feedback; payment provider interface and Stripe payment links with verified, idempotent webhooks;
Meta and Google lead and conversion adapters behind flags; email capture.

Acceptance:

- A campaign never sends to a suppressed contact or beyond the frequency cap (tested).
- Review requests do not depend on sentiment or feedback score (tested).
- A payment is marked paid only from a verified webhook; a browser return alone changes nothing; duplicates are ignored.
- Cost per booked job is shown only when cost data exists.

Features: LC-07, LC-08, LC-11, MK-02 to MK-12, IN-08, IN-09, IN-11, IN-12, AN-09, AN-10.

## Phase 12: hardening and production readiness

Branch `feature/phase-12-hardening`. Commit `feat(platform): add subscriptions, flags and production readiness`.

Scope: plans, subscriptions, usage counters and entitlements; feature flags; template administration; audit search and
export; retention jobs and data deletion; job and integration monitoring views; two-factor authentication; metrics and
tracing hooks; backup and restore procedure with a tested restore; security and dependency review; load test against
stated targets; accessibility review; deployment, rollback and migration guides; runbook; launch checklist.

Acceptance:

- A feature disabled by plan or flag is unavailable in both API and UI (tested).
- Deleting a contact removes or anonymizes all personal data and files (tested).
- A restore from backup into a fresh database passes the test suite's smoke checks.
- `npm audit` has no high or critical findings without a recorded exception.
- The launch checklist is complete or each open item has an owner.

Features: AD-05, AD-06, AD-10, AD-13, AD-15, AD-16, AD-17, AD-18.

## Phase 13: future roadmap (not built)

Real-time AI voice, multilingual voice, public business profiles and agent APIs, wider payments, autonomous agents,
technician copilot, forecasting, advanced dispatch, other verticals. Extension points are noted in
[ARCHITECTURE.md](../ARCHITECTURE.md); nothing is implemented until separately approved.

Features: MR-10.
