# QuoteRing architecture

QuoteRing is product 1 on a reusable core platform. This document is the map; decisions and their reasons are in
[adr/](adr/).

## 1. Shape

A modular monolith in one repository. Two processes run from the same code and the same database:

```mermaid
flowchart LR
  subgraph Clients
    W[Contractor and admin web app]
    P[Public request page]
    T[Twilio, calendar, CRM, payment providers]
  end
  subgraph Deployment
    API[apps/api: HTTP API and webhooks]
    WK[apps/worker: background jobs]
  end
  DB[(PostgreSQL: data, job queue, outbox)]
  S3[(Object storage)]
  LLM[AI provider]
  W --> API
  P --> API
  T -- signed webhooks --> API
  API --> DB
  WK --> DB
  API --> S3
  WK --> S3
  WK --> LLM
  WK -- outbound calls --> T
```

The API answers quickly and records work; the worker does anything slow or retryable (sending messages, AI calls,
calendar and CRM sync). Both are stateless, so either can be scaled out.

## 2. Repository layout

| Path              | Side     | Contents                                                                      |
| ----------------- | -------- | ----------------------------------------------------------------------------- |
| `apps/web`        | frontend | React app: contractor workspace, platform console, public pages               |
| `packages/ui`     | frontend | Design tokens and accessible components                                       |
| `apps/api`        | backend  | Fastify server: routes, access control, webhook endpoints. No business rules  |
| `apps/worker`     | backend  | Job handlers and schedules. Thin wrappers around functions in core            |
| `packages/core`   | backend  | Every business domain, the vendor adapters, configuration, logging and jobs   |
| `packages/db`     | backend  | Drizzle schema, migrations, tenant-scoped database access, row-level security |
| `packages/shared` | both     | Zod schemas, API contracts, error codes, permissions, pure calculations       |
| `scripts`         | tooling  | Database setup and migration, backup and restore check, smoke test, load test |

Inside `apps/web/src`: `pages/` holds the screens by business area, `layouts/` the two page frames, and
`lib/` the API client, session and formatting helpers.

Inside `packages/core/src`, one folder per domain:

| Folder          | Domain                                                                 |
| --------------- | ---------------------------------------------------------------------- |
| `identity`      | Accounts, sessions, two-step sign-in, businesses, plans, audit, email  |
| `setup`         | Business profile, services, hours, service area, templates, onboarding |
| `leads`         | Intake, contacts, duplicates and merging                               |
| `channels`      | The channel-neutral sender interface and its Twilio and mock adapters  |
| `messaging`     | Calls, messages, numbers and the send gate                             |
| `conversations` | Inbox, website chat, staff replies                                     |
| `ai`            | Provider interface, prompt, tools and the turn rules                   |
| `scheduling`    | Appointments, reminders, the calendar interface and its Google adapter |
| `evidence`      | Uploads, file storage (local and S3), photo reading                    |
| `pricing`       | Pricing rule versions, estimates and quotes                            |
| `integrations`  | Jobber, outgoing webhooks, API keys, outbound events                   |
| `growth`        | Payments (Stripe), review requests, campaigns                          |
| `analytics`     | Reports, CSV and PDF                                                   |
| `alerts`        | Notifications to the business's own people                             |
| `privacy`       | Removing a customer's data, retention                                  |

The first plan had separate packages for messaging, channels, AI, integrations and the home-services vertical. They
were kept as folders of core instead; [DECISIONS.md](DECISIONS.md) says why and when to split them out.

### Vendor adapters

Everything that knows a vendor's wire format is in one file, behind an interface, chosen by a factory from
configuration. Replacing or upgrading a vendor touches that file and its contract test, and nothing else.

| Vendor             | Interface          | Adapter file                      | Chosen by                          |
| ------------------ | ------------------ | --------------------------------- | ---------------------------------- |
| Twilio             | `ChannelSender`    | `core/src/channels/twilio.ts`     | `channels/factory.ts`              |
| Anthropic (Claude) | `AiProvider`       | `core/src/ai/anthropic.ts`        | `ai/factory.ts`                    |
| Google Calendar    | `CalendarProvider` | `core/src/scheduling/calendar.ts` | `scheduling/factory.ts`            |
| Jobber             | `CrmProvider`      | `core/src/integrations/crm.ts`    | `integrations/factory.ts`          |
| Stripe             | functions          | `core/src/growth/stripe.ts`       | per-business key, in `payments.ts` |
| S3-compatible      | `FileStorage`      | `core/src/evidence/storage.ts`    | `createFileStorage`                |
| SMTP               | `Mailer`           | `core/src/identity/mailer.ts`     | `createMailer`                     |

The assistant's instructions are one versioned file, `core/src/ai/prompt.ts`. Each adapter has a mock or a
replaceable `fetch`, which is how the tests run without a network.

### Dependency rule

```mermaid
flowchart TD
  web[apps/web] --> ui[packages/ui]
  web --> shared[packages/shared]
  api[apps/api] --> core[packages/core]
  worker[apps/worker] --> core
  core --> db[packages/db]
  core --> shared
  db --> shared
```

- `packages/shared` imports nothing from the workspace.
- Browser code imports only `packages/shared` and `packages/ui`.
- Packages never import an app.
- ESLint enforces these boundaries (`eslint.config.js`).

A second product (clinics, e-commerce) would add its own domain folders and routes; at that point the home-services
folders move to a package of their own.

## 3. Domain model

Everything below `tenants` carries `tenant_id`. Names are final table names.

```mermaid
erDiagram
  tenants ||--o{ memberships : has
  users ||--o{ memberships : has
  users ||--o{ sessions : has
  tenants ||--o{ locations : has
  tenants ||--o{ services : offers
  tenants ||--o{ contacts : knows
  contacts ||--o{ leads : raises
  leads ||--o{ lead_events : timeline
  contacts ||--o{ conversations : talks
  conversations ||--o{ messages : contains
  leads ||--o{ calls : from
  leads ||--o{ evidence_files : has
  leads ||--o{ estimates : priced
  estimates ||--o{ quotes : becomes
  leads ||--o{ appointments : books
  appointments ||--o| jobs : becomes
  jobs ||--o{ payments : paid
  tenants ||--o{ consents : records
  tenants ||--o{ audit_events : records
```

| Group                   | Tables                                                                                                                                                                                                        | Phase |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Identity                | `users`, `sessions`, `tenants`, `memberships`, `invitations`, `audit_events`                                                                                                                                  | 2     |
| Configuration           | `locations`, `business_hours`, `holidays`, `service_areas`, `services`, `service_questions`, `team_members`, `escalation_contacts`, `pricebook_items`, `ai_settings`, `template_versions`, `onboarding_state` | 3     |
| Leads                   | `contacts`, `contact_identities`, `leads`, `lead_events`, `lead_sources`, `duplicate_candidates`                                                                                                              | 4     |
| Telephony and messaging | `phone_numbers`, `calls`, `conversations`, `messages`, `message_deliveries`, `webhook_events`, `consents`, `suppressions`, `recovery_rules`                                                                   | 5     |
| AI                      | `ai_runs`, `ai_tool_calls`, `qualification_states`                                                                                                                                                            | 6     |
| Scheduling              | `calendar_connections`, `appointments`, `appointment_events`, `reminders`                                                                                                                                     | 7     |
| Evidence and pricing    | `evidence_files`, `visual_observations`, `pricing_rule_versions`, `estimates`, `quotes`, `quote_events`                                                                                                       | 8     |
| Integrations            | `integration_connections`, `sync_records`, `sync_failures`, `outbound_webhooks`, `api_keys`                                                                                                                   | 10    |
| Growth and payments     | `campaigns`, `campaign_sends`, `review_requests`, `feedback`, `payments`, `attribution_touches`                                                                                                               | 11    |
| Platform                | `plans`, `subscriptions`, `usage_counters`, `feature_flags`, `job_runs`                                                                                                                                       | 12    |

Conventions:

- Primary keys are UUID v7 (time-ordered) generated by the application.
- Money is an integer in the smallest currency unit plus an ISO currency code. Never a float.
- Times are `timestamptz` in UTC. A business's time zone is an IANA name on the location; conversion happens at the edge.
- Phone numbers are stored in E.164.
- Estimated, booked, completed and paid amounts are separate columns and separate report lines. They are never summed.

## 4. Tenant isolation

Three independent layers ([ADR-0004](adr/0004-tenant-isolation.md)):

1. **Request context.** The tenant comes from the signed-in user's active membership, looked up on the server. A tenant
   id in a URL is only a selector and is checked against memberships; one in a body or header is ignored.
2. **Scoped data access.** Tenant-owned tables are reachable only through `withTenant(tenantId, fn)`, which opens a
   transaction and sets `app.tenant_id` for that transaction. There is no unscoped query helper for tenant tables.
3. **Row-level security.** Every tenant-owned table has `FORCE ROW LEVEL SECURITY` and a policy comparing `tenant_id`
   with `app.tenant_id`. The application's database role is not a superuser and cannot bypass it. A query that forgets
   the tenant returns nothing instead of another tenant's rows.

Foreign keys between tenant-owned tables include `tenant_id`, so a row cannot point at another tenant's row.

Platform administrators use a separate, audited path (`withPlatform`) that requires the platform role on the session.

Webhooks have no session. The tenant is resolved from the provider's own identifier (for example the called number
mapped in `phone_numbers`) after the signature is verified, never from a value an attacker can choose freely.

## 5. Authentication and authorization

([ADR-0005](adr/0005-auth-and-sessions.md))

- Passwords: Argon2id. Sign-in answers the same way for an unknown email and a wrong password, and is rate limited.
- Sessions: an opaque random token in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie. Only its SHA-256 hash is stored.
  Sessions can be listed and revoked; password change revokes all of them.
- CSRF: state-changing requests must carry a custom header and an allowed `Origin`.
- Roles: `owner`, `admin`, `dispatcher`, `technician`, `analyst` per tenant, plus the platform-level `platform_admin`.
- Permissions are a fixed list in code (`leads:read`, `pricing:write`, ...). Roles map to permissions in one table in
  `packages/core`. Every protected route declares the permission it needs; a route without a declaration fails closed.
- The web app hides what a role cannot do, but the server decides.

## 6. API conventions

- Base path `/api/v1`. JSON only. Request and response schemas are Zod schemas in `packages/shared`, used by both the
  server (validation) and the client (types).
- Tenant routes: `/api/v1/t/:tenantId/...`. Platform routes: `/api/v1/platform/...`. Public routes: `/api/v1/public/...`.
  Webhooks: `/webhooks/:provider/...`.
- Lists are cursor-paginated: `?limit=&cursor=` and a response of `{ "items": [], "nextCursor": null }`.
- Writes that can be retried accept an `Idempotency-Key` header.
- Errors always look like this, with a stable `code`:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "Readable summary",
    "details": [],
    "requestId": "..."
  }
}
```

| Status | Codes                                                   |
| ------ | ------------------------------------------------------- |
| 400    | `validation_failed`, `bad_request`                      |
| 401    | `unauthenticated`                                       |
| 403    | `forbidden`, `csrf_failed`                              |
| 404    | `not_found` (also returned for another tenant's record) |
| 409    | `conflict`, `idempotency_conflict`                      |
| 422    | `rule_violation` (a business rule refused the action)   |
| 429    | `rate_limited`                                          |
| 5xx    | `internal_error`, `provider_unavailable`                |

## 7. Webhooks and background work

1. Verify the provider signature over the raw body. Reject on failure.
2. Insert into `webhook_events` with a unique key `(provider, external_event_id)`. A duplicate is acknowledged and dropped.
3. In the same transaction, enqueue a job. Reply 2xx.
4. The worker processes the job with retry and backoff. After the last attempt it is marked failed and stays visible
   for manual replay.

Outbound side effects (send SMS, create calendar event, push to CRM) are jobs with a deterministic idempotency key, so a
retry cannot send twice. Delivery status is stored separately from the send request.

The queue is PostgreSQL-backed ([ADR-0006](adr/0006-postgres-job-queue.md)).

## 8. Messaging model

One internal model for every channel:

```
InboundEvent  { channel, providerEventId, from, to, body?, media[], occurredAt }
OutboundMessage { conversationId, channel, body, templateId?, purpose }
```

SMS, WhatsApp, voice events, web chat and email are adapters that translate to and from this model. Business logic
(missed-call recovery, qualification, reminders) only sees the internal model.

Before any outbound message, a single **send gate** checks, in order: tenant activation and test mode, channel enabled
for the country profile, suppression list, consent for the message's purpose, quiet hours in the recipient's time zone,
and rate limits. A refusal is recorded with its reason.

## 9. AI

([ADR-0007](adr/0007-ai-safety.md))

- `AiProvider` is an interface with `generateStructured(schema, input)` and `describeImage(schema, input)`. A
  deterministic mock is the default; a real provider is enabled only by configuration.
- Every model output is parsed against a Zod schema. A failed parse is retried once, then routed to human review.
- The model can only request tools from an allowlist. Each tool has a schema, a required permission and a risk tier,
  and runs with the tenant context of the conversation. Unknown tools are refused.
- The model never computes a price, never confirms a booking and never invents availability. Those come from the
  pricing engine and the booking service.
- Customer text is passed as data, clearly delimited, never as instructions. Tenant configuration is validated data,
  not free-form prompt code.
- Safety keywords and classifications (gas, fire, electrical hazard, flooding, medical) trigger the configured
  escalation and a fixed safe message.
- `ai_runs` stores the structured decision, a short reason, token counts and tool calls. It does not store chain of thought.

## 10. Security and privacy summary

| Concern          | Approach                                                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Secrets          | Environment variables validated at start; never logged. Integration credentials encrypted with AES-256-GCM using a key from the environment, with a key id for rotation. |
| Logging          | Structured JSON. Message bodies, phone numbers, emails, tokens and file URLs are redacted by default.                                                                    |
| Input            | Zod validation at every boundary; parameterized SQL only.                                                                                                                |
| Public endpoints | Rate limits, honeypot and time checks on forms, size limits.                                                                                                             |
| Files            | Type and size checks, random object keys, short-lived signed URLs, retention rules.                                                                                      |
| Consent          | `consents` records source, purpose, status and time. `suppressions` is checked by the send gate. STOP and equivalents are handled per channel.                           |
| Deletion         | Contact erasure removes or anonymizes messages, evidence and identities, and is audited.                                                                                 |
| Audit            | Sign-in, permission, configuration, export, deletion and platform-admin actions are recorded.                                                                            |
| Headers          | Helmet defaults, strict CORS allowlist, CSP for the web app.                                                                                                             |

Having these features does not make a deployment legally compliant. Country rules need professional review before
production messaging is enabled; see `docs/COMPLIANCE_NOTES.md`.

## 11. Frontend

- React with React Router and TanStack Query. The session is a cookie; nothing sensitive is kept in `localStorage`.
- Query keys always start with the tenant id. Switching tenant clears the cache.
- `packages/ui` holds CSS custom property tokens (color, type, space, radius, shadow) and accessible components.
  Screens use tokens only, so an approved design can be applied by changing tokens and component styles.
- Navigation is built from one definition filtered by role, plan, feature flag and industry template.
- Three surfaces in one app: `/app/...` (contractor workspace), `/platform/...` (platform admin), `/r/:slug` (public
  request page, mobile first).
- `/demo` is a sandbox anyone can open without an account (`apps/web/src/pages/demo`). It replays one missed call with
  sample data, calls no API and stores nothing. Only the quote arithmetic is live, done by `quoteTotals`; the texts are
  previews and the photo reading is a prepared sample held to `imageAnalysisSchema` by a test.

## 12. Logging

One structured JSON line per event, written by the shared logger (`packages/core/src/logger.ts`, pino). Never
`console`: ESLint refuses it outside `scripts/` and the two `main.ts` files.

- **`event`** names what happened as `area.action`: `webhook.rejected`, `job.completed`, `vendor.call`. Search on
  it. `name` is the process (`api` or `worker`).
- **Correlation:** every API line carries `reqId`, which is also the `requestId` in an error response. Every job
  line carries `job` and `jobId`. Domain lines add the id they concern (`messageId`, `appointmentId`, ...).
- **Vendor calls:** every request to Twilio, Anthropic, Google, Jobber, Stripe, S3 and a business's webhook address
  logs `vendor.call` with `vendor`, `method`, `host`, `status` and `durationMs`. The path, query, headers and
  body are never logged: they carry account ids, tokens and customer data.
- **Redaction** is not left to the call site. The logger replaces phone numbers, email addresses, tokens, message
  bodies and file links in every object and string it is given (`packages/core/src/redact.ts`).
- **Errors** are logged with `err` (message and stack) once, where they are handled: the API's error handler for
  requests, the job queue for jobs.

## 13. Testing

| Kind        | Tool                                        | Notes                                            |
| ----------- | ------------------------------------------- | ------------------------------------------------ |
| Unit        | Vitest                                      | Domain logic: pricing, rules, schedules, parsers |
| Integration | Vitest + real PostgreSQL (`quotering_test`) | Routes, row-level security, migrations, jobs     |
| Component   | Vitest + Testing Library                    | Important controls and forms                     |
| Smoke       | `npm run test:smoke`                        | Read-only checks against a running deployment    |
| Contract    | Vitest with recorded provider payloads      | Twilio, calendar, CRM, Stripe adapters           |

Every phase adds a tenant-isolation test for each new tenant-owned table. A known defect is written as
`it.fails('[ID] correct behaviour')`.
