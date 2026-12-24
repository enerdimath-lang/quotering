# Backlog

What is paused, half-built or deliberately left out, and how to pick each one up. The 2026-12-24 cleanup found no
commented-out code and no unfinished code paths in the repository, so nothing was extracted from source files: this
list comes from the limitations recorded while building ([history/PHASE_LOG.md](history/PHASE_LOG.md)) and from
settings that exist but have no effect yet.

Before launch, the open items are in [LAUNCH_CHECKLIST.md](LAUNCH_CHECKLIST.md). This file is what comes after.

## Stored but not yet applied

These exist in the database and API (`aiSettingsSchema` in `packages/shared/src/business.ts`) and are hidden in
`apps/web/src/pages/setup/AssistantPage.tsx` until they do something. What a business stored is kept.

| Setting                                    | Where                                 | To switch on                                                               |
| ------------------------------------------ | ------------------------------------- | -------------------------------------------------------------------------- |
| `mayOfferBooking`: offer appointment times | `ai_settings`, `core/src/ai/turn.ts`  | Call the free-times function from the turn rules; book through the service |
| `maySharePrices`: give price ranges        | `ai_settings`, `core/src/ai/turn.ts`  | Read an estimate from the pricing engine; never let the model name a price |
| `afterHours`: after-hours behaviour        | `ai_settings`                         | Apply in the turn rules using `shared/src/hours.ts`                        |
| `highValueThresholdCents`                  | `ai_settings`                         | Compare with the estimate and hand over to a person above it               |
| WhatsApp                                   | `WHATSAPP_ENABLED`, `channels/twilio` | Needs an approved sender and message templates; then set the flag          |

## Needed before running more than one API process

- **Shared store for rate limits and the sign-in pause.** Both count in memory per process
  (`apps/api/src/plugins/throttle.ts`, `@fastify/rate-limit`). A PostgreSQL table or Redis behind the same interface.
- **S3 for uploads** is built (`FILE_STORAGE=s3`) but verified against published signing examples only.

## From the 2026-12-24 audit

Open findings, with why each waits, are in [audit/20-POINT-PRODUCTION-AUDIT.md](audit/20-POINT-PRODUCTION-AUDIT.md).
In the order they would hurt:

- Campaign sending runs inside one web request; move it to a job. The worker sends about one text every two seconds.
- Google Calendar entries need an id of our own, so a retry cannot create a second one.
- Uploads are held whole in memory with no limit on how many at once.
- The payments list filters after taking 100 rows, and runs a query per row.
- No limit on idle transactions, because two paths call file storage inside one.

## Operations

- A rotation tool for `CREDENTIALS_ENCRYPTION_KEY`. Stored values carry no key id, so rotation means decrypting
  and re-encrypting every stored credential in one run.
- Distributed tracing. Requests are followed by request id and job id in the logs today.
- Pre-computed report figures. Reports are computed on request from at most 50,000 rows per kind.
- A retention job for held-back and "outcome unknown" messages; nobody is notified of the latter.
- Deployment files. No hosting was chosen, so there is no Dockerfile or platform configuration; the commands are in
  [OPERATIONS.md](OPERATIONS.md).
- End-to-end browser tests (Playwright) were planned in `ARCHITECTURE.md` and not written.
- API description. `@fastify/swagger` was installed and never registered; it was removed in the cleanup. Routes
  already carry Zod schemas, so registering it with `fastify-type-provider-zod`'s transform is a small job.

## Product

- Billing for QuoteRing itself. Plans are set by hand through the platform API.
- Two-step sign-in required for platform administrators.
- Embeddable request form and chat widget (needs a per-business list of allowed sites).
- CAPTCHA on public forms. A trap field, a timing check and a rate limit are what runs today.
- Customer list, and editing a customer's name and details.
- Undo for a merge of two customers.
- Technician working hours and time off; reading other events from an external calendar.
- Customers booking, moving or cancelling by themselves.
- Sending later what quiet hours held back.
- Calendar grid with drag and drop; route planning.
- Materials list and markup rules; deposits, refunds, partial payments, invoices; a PDF of a quote.
- Photos sent as picture messages; reading videos; malware scanning and resizing of uploads.
- Voicemail and call recording; buying numbers through the provider; a Twilio sub-account per business.
- Charts, period comparison, figures by month or service.
- Campaign scheduling, A/B tests, email campaigns, tracked links.
- More CRM adapters behind `CrmProvider` (Housecall Pro, Workiz, ServiceTitan); copying quotes and visits to Jobber.
- More calendars behind `CalendarProvider`; more than one calendar per business.
- Public API beyond leads; a webhook for later changes to a lead.
- A general feature-flag system for gradual roll-outs; a screen for template administration.
- Service areas by radius or drawn on a map; opening hours past midnight.
- Fuzzy name matching for duplicates.

## Not started (needs separate approval)

Real-time AI voice, multilingual voice, public business profiles and agent APIs, autonomous agents, a technician
copilot, forecasting, advanced dispatch, other verticals. See Phase 13 in
[history/IMPLEMENTATION_ROADMAP.md](history/IMPLEMENTATION_ROADMAP.md).
