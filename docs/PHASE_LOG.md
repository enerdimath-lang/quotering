# Phase log

One entry per phase, newest last. Commands listed under "Checks" were actually run; results are as observed.

## Phase 0: discovery and architecture (2026-12-09)

- **Outcome:** repository initialised; existing reference code surveyed; architecture, decisions and roadmap written. No
  feature code.
- **Decisions:** ADR-0001 to ADR-0008.
- **Files:** `README.md`, `.gitignore`, `docs/**`.
- **Database:** none. Local PostgreSQL 17.2 confirmed reachable (read-only check).
- **Checks:** none applicable (documents only).
- **Known limitations:** no approved design files; first market and trade not chosen; no provider credentials.
- **Git:** branch `main`, commit `docs: phase 0 discovery, architecture and roadmap`.
- **Next:** Phase 1, foundation.

## Phase 1: foundation (2026-12-09)

- **Outcome:** a running, tested skeleton. The API answers health, readiness and metadata requests with the standard
  error model; the worker processes jobs from a PostgreSQL queue; the web shell shows live service status; the
  database layer enforces tenant isolation.
- **Features:** foundations for AD-08 (API security), AD-09 (data isolation) and AD-15 (job monitoring). No feature ID
  is complete in this phase.
- **Decisions:** implemented ADR-0002 to ADR-0006. React Router 7 and jsdom 29 are pinned because the local Node is
  22.20 (recorded in ADR-0002).
- **Files:** root tooling (`package.json`, `tsconfig.base.json`, `eslint.config.js`, `vitest.config.ts`,
  `.github/workflows/ci.yml`, `.env.example`), `scripts/`, `packages/{shared,db,core,ui}`, `apps/{api,worker,web}`.
- **Database:** role `quotering_app` (no superuser, no `BYPASSRLS`), databases `quotering` and `quotering_test`,
  schema `pgboss` with the `system.ping` queue and its dead-letter queue. No application tables yet.
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors in 8 projects,
  73 tests in 11 files passed, API, worker and web builds succeeded. Also started the API from source and from the
  production bundle and called `/healthz`, `/readyz`, `/api/v1/meta` and an unknown route by hand.
- **Security checks:** application role cannot bypass row-level security, change schema or drop policies; no rows are
  visible or writable without a tenant; cross-tenant insert, update, re-assignment and delete are refused; the tenant
  setting does not survive a transaction; logs redact phones, emails, tokens, bodies and query strings; unexpected
  errors never reach the client; CORS allows only the web origin; rate limit returns 429.
- **Known limitations:** CI has not run on GitHub (no remote). The web bundle is 605 kB before splitting; routes are
  split when real screens arrive in Phase 2. `npm audit` reports 4 moderate findings, all in the development-only
  esbuild copy inside drizzle-kit.
- **Git:** branch `feature/phase-01-foundation`, commit `chore(platform): establish monorepo foundation`.
- **Next:** Phase 2, identity, tenants, users and permissions.

## Phase 2: identity, tenants, users and permissions (2026-12-10)

- **Outcome:** a person can register a business, sign in, invite a team with roles, and manage it. Every request
  resolves who is asking and what they may do from the database; nothing about identity is trusted from the client.
- **Features:** ON-01, AD-02, AD-03, AD-04 and AD-09 done. AD-01, AD-07 and AD-08 partial (see traceability notes).
- **Decisions:** implemented ADR-0004 and ADR-0005 as written. Additions made while building:
  - Routes declare their access (`public`, `user`, `tenant` plus a permission, `platform`). The server refuses to
    start if an `/api` route declares none, and a tenant route must carry `:tenantId` in its path.
  - A business the caller does not belong to answers 404, identical to one that does not exist.
  - Permission is checked before the body is validated, so a refused caller learns nothing about a route.
  - The platform role is granted from the command line only (`npm run platform:admin`). There is no HTTP route for it.
  - A platform administrator gets no access to the routes of a business; they act through the platform console.
  - Nobody can change or remove their own membership, and only an owner can create, change or remove an owner. This
    is what stops a business losing its last owner.
  - Sign-in is paused for an address after 8 wrong passwords in 15 minutes (per process; see limitations).
- **Files:** `packages/shared/src/{permissions,identity}.ts`; `packages/db/src/schema/identity.ts`,
  `packages/db/drizzle/0000_identity.sql`, `packages/db/src/{tenancy,rls}.ts`; `packages/core/src/identity/*`;
  `apps/api/src/plugins/{access,throttle}.ts`, `apps/api/src/routes/{auth,tenant,platform}.ts`;
  `apps/worker/src/handlers.ts`; `apps/web/src/{lib,layouts,pages}`; `packages/ui` form, table and confirm
  components; `scripts/platform-admin.ts`.
- **Database:** migration `0000_identity` adds `users`, `sessions`, `auth_tokens`, `tenants`, `memberships`,
  `invitations` and `audit_events`. Row-level security is forced on the tenant tables. `audit_events` is
  append-only: update, delete and truncate are revoked from the application role. New queue
  `identity.purge-expired`, scheduled hourly. Applied to `quotering` and `quotering_test`.
- **API:** `/api/v1/auth/*` (register, login, logout, me, password forgot, reset and change, email verify and
  resend, sessions, invitation preview and accept), `/api/v1/t/:tenantId` (business, members, invitations, audit
  events), `/api/v1/platform/*` (tenants, users).
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors, 232 tests in 20 files
  passed (140 API, 22 database, 36 web, plus core, shared, UI and worker), API, worker and web builds succeeded. Also
  ran a 14-step live test against the production build of the API on the development database: register, confirm
  email from the development outbox, invite, accept, role checks, cross-business 404, audit log, sign-out. The
  server log from that run contained no passwords, tokens or email addresses. The test accounts were removed
  afterwards with `scripts/smoke-cleanup.ts`.
- **Security checks (all automated):** Argon2id hashes only; the session token is stored as a SHA-256 hash and sent in
  an HttpOnly, SameSite=Lax cookie; idle (7 days) and absolute (30 days) expiry; sign-out, password change, password
  reset and account disable revoke sessions on the server; a wrong password and an unknown email are
  indistinguishable; password reset does not reveal whether an account exists; reset, confirmation and invitation
  links are single-use, expire, and cannot be used for one another; state-changing requests need the CSRF header and
  an allowed origin; a second registration for an existing email cannot take over the account; an invitation for an
  existing account cannot set its password; concurrent acceptance creates one membership; for every tenant route a
  member of business A gets 404 on business B, including by naming a member or invitation of B under the path of A;
  every role is tested against every tenant route; a tenant id in a body or header is ignored; search input is
  treated as text; the audit log cannot be altered by the application.
- **Known limitations:**
  - No second sign-in factor yet. Planned with the security hardening in Phase 12.
  - The failed-sign-in pause and the rate limiter keep their counters in memory per API process. With several API
    instances the effective limits multiply. A shared store is a Phase 12 item.
  - Email is sent over SMTP. Without `SMTP_URL` (development only) messages are written to `storage/dev-mail`.
    Delivery to a real mailbox has not been tested, because no SMTP credentials were provided.
  - An owner cannot leave a business or hand it over in one action; another owner has to change their role.
  - Pages behind sign-in now load on demand, but the main web bundle is still 647 kB (192 kB compressed) because it
    is mostly libraries. Splitting vendor code is a Phase 12 performance item.
  - The web screens use the interim design tokens. No approved design files were provided.
- **Git:** branch `feature/phase-02-identity`, commit `feat(auth): add tenant-aware authentication and roles`.
- **Next:** Phase 3, business onboarding and configuration.

## Phase 3: onboarding and service templates (2026-12-10)

- **Outcome:** an owner can set the business up: details and locations, services and intake questions (from an
  industry template or by hand), service area, opening hours and holidays, a pricebook, assistant settings,
  emergency contacts, notification preferences and team skills. A checklist shows what is left, and the business
  stays in test mode until the required items are done and someone with permission switches it to live.
- **Features:** ON-02 to ON-08, DB-11, DB-12, DB-16 and DB-17 done. ON-09 to ON-12, DB-13 to DB-15 and AD-18
  partial: the configuration is stored and validated here, and the behaviour that uses it arrives in later phases.
- **Decisions:**
  - Templates are data in the code base (`packages/core/src/setup/templates.ts`), versioned, with permanent keys.
    Applying one adds what is missing by key and never overwrites what a business has changed, so applying twice,
    or two requests at once, is safe. Templates contain no prices.
  - Money is stored and sent as whole cents. The screen converts typed amounts with string arithmetic.
  - The same price rules are enforced three times: on screen, in the API schema, and as database checks.
  - Assistant settings are fixed fields with options and length limits. There is no free "instructions" field, and
    unknown fields are dropped. AI disclosure and safety escalation are not settings.
  - Going live needs profile, location, services, hours, service area and pricing. Emergency contacts and assistant
    settings are optional. Returning to test mode is always allowed.
  - Prices have their own permissions (`pricing:read`, `pricing:write`), so a dispatcher can see setup without
    seeing prices, and a technician sees neither.
  - Responses use plain schemas. Input schemas that normalise what people type cannot be used to describe a response.
- **Files:** `packages/shared/src/{hours,postal,business}.ts`; `packages/db/src/schema/business.ts`;
  `packages/core/src/setup/*`; `apps/api/src/routes/setup.ts`; `apps/web/src/pages/setup/*`,
  `apps/web/src/pages/tenant/BusinessSettingsPage.tsx`, `apps/web/src/lib/{money,tenantApi}.ts`; text area and
  checkbox components in `packages/ui`.
- **Database:** migration `0001_business_setup` adds `business_profiles`, `locations`, `tenant_templates`,
  `services`, `service_questions`, `price_items`, `service_areas`, `business_hours`, `holidays` and
  `member_services`, all under forced row-level security with same-business foreign keys. Migration
  `0002_holiday_hours_check` tightens one check (see below). Applied to `quotering` and `quotering_test`.
- **API:** under `/api/v1/t/:tenantId`: `profile`, `locations`, `templates` and `templates/apply`, `services` and
  `services/:id/questions`, `service-areas` and `service-areas/check`, `hours` and `hours/status`, `holidays`,
  `price-items`, `ai-settings`, `emergency-settings`, `notification-settings`, `team-skills` and
  `members/:id/skills`, `onboarding`, `mode`.
- **Checks:** Prettier clean, ESLint 0 problems, TypeScript 0 errors, 438 tests in 26 files passed (68 new API tests for
  setup, 23 new web tests, 14 new database tests, template and shared rule tests), API, worker and web builds
  succeeded. `drizzle-kit generate` reports no difference between the schema and the migrations. Not run this
  phase: a live test against the built API in a browser.
- **Found by the tests while building:**
  - Saving emergency contacts returned a server error, because a normalising input schema was used for the
    response. Fixed with separate response schemas.
  - The database accepted a holiday with an opening time and no closing time, because a comparison with a missing
    value is unknown and a check accepts unknown. The API already refused it; migration `0002` closes the gap in the
    database and treats any such existing row as closed all day.
- **Security checks (all automated):** every setup route answers 404 to a member of another business; a record of
  another business cannot be changed, removed or linked by naming it under one's own path; the database refuses a
  price or a skill that points at another business's service; every write is refused for an analyst and the data is
  byte-for-byte unchanged afterwards; a technician cannot read prices or any setup page; a dispatcher cannot read
  prices; the mode cannot be changed through the profile; emergency phone numbers do not appear in the audit log;
  price changes record the old and new amount.
- **Known limitations:**
  - Service areas are postal codes, postal code areas and city names. Radius and drawn map areas are not supported.
  - Opening hours cannot run past midnight. The screen edits one span per day; several spans per day work through
    the API.
  - Prices can be added and removed on screen; changing one in place is available through the API only. Locations
    likewise.
  - Templates cover plumbing, heating and cooling, roofing and cleaning, in English. Postal formats cover the US,
    Canada, the UK, Australia and India.
  - Test mode is recorded and enforced for activation. Nothing is sent to customers yet, so "nothing is sent in test
    mode" becomes real, and must be tested, in the messaging and voice phases.
  - The web screens use the interim design tokens. No approved design files were provided.
- **Git:** branch `feature/phase-03-onboarding`, commit `feat(onboarding): add business setup and service templates`.
- **Next:** Phase 4, lead capture and management.

## Phase 4: lead capture and management (2026-12-10)

- **Outcome:** a customer can ask a business for work through its public request page, and the team can see, search,
  assign and work every lead with its full history. Repeat customers are recognised, and possible duplicates are put
  in front of a person instead of being merged by the system.
- **Features:** LC-05, LC-12 to LC-16, MK-01 and DB-05 done. DB-06 partial.
- **Decisions:**
  - A contact belongs to one business. The same person contacting two businesses is two unrelated contacts.
  - Matching: the same phone number always joins the existing contact. The same email joins it unless the phone
    numbers disagree. Same email with a different phone, phone and email pointing at two contacts, and same name with
    the same postal code are uncertain: the contacts stay apart and the pair goes to a review queue.
  - A merge deletes nothing. Requests, phone numbers, emails, consent answers and history move to the kept contact,
    and the other is marked as merged into it. A dismissed pair is not raised again.
  - The public page names the business by the slug in its address and by nothing else. A new row-level security
    policy lets a transaction that presents a slug read that one active business; it opens no other table.
  - The public endpoint answers 202 with the same body whether the request was stored, was a repeat, or was
    discarded as automated. A filled trap field or a form sent in under 2.5 seconds is discarded and nothing is stored.
  - Each form visit carries a request key. The same key creates one lead, also when sent twice at the same moment.
  - Consent is required on the public form, and the exact sentence shown is stored with the answer.
  - Leads created while the business is in test mode are marked as test leads, so later reports can leave them out.
  - Requests are serialised per phone number and per email with transaction-level advisory locks, so two requests
    arriving together cannot both conclude that the contact is new.
- **Files:** `packages/shared/src/leads.ts`; `packages/db/src/schema/leads.ts`, `packages/db/src/{tenancy,rls}.ts`;
  `packages/core/src/leads/{intake,leads,duplicates}.ts`; `apps/api/src/routes/{leads,public}.ts`;
  `apps/web/src/pages/leads/*`, `apps/web/src/pages/public/RequestPage.tsx`.
- **Database:** migration `0003_leads` adds `contacts`, `contact_identities`, `consent_records`, `leads`,
  `timeline_events` and `duplicate_candidates` under forced row-level security with same-business foreign keys, and
  the `public_by_slug` read policy on `tenants`. Applied to `quotering` and `quotering_test`.
- **API:** public: `GET /api/v1/public/b/:slug/request-form`, `POST /api/v1/public/b/:slug/requests`. Under
  `/api/v1/t/:tenantId`: `leads` (list, create), `leads/counts`, `leads/:id` (detail, status), `leads/:id/assignee`,
  `leads/:id/notes`, `duplicates`, `duplicates/:id/merge`, `duplicates/:id/dismiss`.
- **Configuration:** `PUBLIC_FORM_RATE_LIMIT_PER_10_MIN` (default 10 per address), documented in `.env.example`.
- **Checks:** Prettier clean, ESLint 0 problems, TypeScript 0 errors, 536 tests in 30 files passed (49 new API tests for
  leads, 24 new web tests, 14 new database tests, 11 shared rule tests), API, worker and web builds succeeded. The
  first full run of the suite failed with eight timeouts in eight unrelated files at the same moment, because the
  development machine went to sleep during the run; the rerun passed in 49 seconds. Not run this phase: a live test
  against the built API in a browser.
- **Security checks (all automated):** a tenant id, status or test flag sent with a public request is ignored; a
  suspended, unknown or malformed slug answers 404 and stores nothing; the form needs the CSRF header, has a 16 kB
  body limit and a per-address rate limit; hostile text in a name or message is stored and shown as plain text; search
  text is matched as text, not as a pattern or SQL; every lead and duplicate route answers 404 to a member of another
  business, including by naming a lead or duplicate of that business under one's own path, with the data unchanged
  afterwards; a cursor from one business returns nothing from another; a contact is never matched across businesses;
  the database refuses a lead, phone number or history entry that points at another business's contact; technicians
  and analysts can neither read nor change leads; note text stays out of the audit log.
- **Known limitations:**
  - The form is a page hosted by QuoteRing. A snippet to embed it on a business's own website is not built; it needs
    a per-business list of allowed sites.
  - Bot protection is a trap field, a timing check and a rate limit. There is no CAPTCHA. The rate limit counts per
    API process, like the others.
  - Name matching compares whole names exactly after removing case and accents. Nicknames and typing mistakes are
    not recognised.
  - A merge cannot be undone from the screen. The audit log records what was merged.
  - There is no customer list, and a customer's name and details cannot be edited yet.
  - Assigning a lead does not notify anyone yet. Notifications arrive with messaging.
  - The web screens use the interim design tokens. No approved design files were provided.
- **Git:** branch `feature/phase-04-leads`, commit `feat(leads): add lead capture, timeline and duplicate review`.
- **Next:** Phase 5, telephony and missed-call recovery.

## Phase 5: telephony and missed-call recovery (2026-12-10)

- **Outcome:** a call to a business number rings the business's own phone. A call nobody answers becomes a lead,
  and the caller is sent one text if every sending rule allows it. Customers can text the business, and can opt out
  and back in by text. Everything was built and tested against a mock sender and signed test requests. Nothing was
  run against a real Twilio account, because no credentials were provided.
- **Features:** LC-01, LC-02, LC-03, LC-09, MR-01, MR-08, DB-03 and AD-12 done. LC-10, MR-03, MR-04, MR-07, IN-01 and
  AD-11 partial. LC-04 (voicemail) and MR-02 (WhatsApp follow-up) deferred.
- **Decisions:**
  - Provider events arrive under `/webhooks/twilio`, outside `/api`. A request is accepted only when its
    `X-Twilio-Signature` matches the configured public address and form fields. A request that fails answers 403 and
    stores nothing.
  - The business an event belongs to is found from the called number and from nothing else. A new row-level
    security policy lets a transaction that presents a number read that one phone-number row; it opens no other
    table and allows no writing.
  - Each provider event is stored once, by provider and event id. A repeat changes nothing and gets the same answer.
  - Work that follows an event (turning a missed call into a lead, sending a message) is a job enqueued in the same
    transaction as the change that caused it. Both jobs are safe to run more than once.
  - Every outbound message passes one send gate twice, when created and just before sending. A refused message is
    stored with its reason and is not sent later. The rules are listed in `docs/COMPLIANCE_NOTES.md`.
  - A message is never sent twice. If the provider's answer is lost, the message is marked "outcome unknown" for a
    person to follow up; only a clear, temporary refusal is retried.
  - Missed-call replies are off until the business switches them on. A business in test mode reaches only the test
    numbers it listed. A business with no country set, or a country without a profile, sends nothing automatic.
  - A caller who rings again joins their open lead instead of creating a new one, and is texted at most once per
    30 minutes and three times a day.
  - An answered call is linked to a known customer but does not create one.
  - A delivery report is stored as its own row. It can move a message's status forward (sent to delivered or
    failed); it never changes the text, the recipient or the send time.
  - An opt-out made by the customer can be undone only by the customer.
  - Deviation from `docs/ARCHITECTURE.md`: channel adapters and messaging logic live in
    `packages/core/src/{channels,messaging}` and not in separate packages. They share transactions, jobs and the
    lead services with the rest of core, and a package boundary would add wiring without isolating anything yet.
- **Files:** `packages/shared/src/messaging.ts`; `packages/db/src/schema/telephony.ts`,
  `packages/db/src/{tenancy,rls}.ts`; `packages/core/src/channels/{types,twilio,factory}.ts`,
  `packages/core/src/messaging/{numbers,messages,calls}.ts`, `packages/core/src/jobRegistry.ts`;
  `apps/api/src/routes/{twilioWebhooks,telephony}.ts`; `apps/worker/src/handlers.ts`;
  `apps/web/src/pages/calls/CallsPage.tsx`, `apps/web/src/pages/setup/PhonePage.tsx`;
  `docs/COMPLIANCE_NOTES.md`, `docs/TELEPHONY_TEST_CHECKLIST.md`.
- **Database:** migration `0004_telephony` adds `phone_numbers`, `webhook_events`, `calls`, `conversations`,
  `messages`, `message_deliveries` and `suppressions` under forced row-level security with same-business foreign
  keys, the `by_called_number` read policy, and `recovery_settings` on `business_profiles`. Applied to `quotering`
  and `quotering_test`. Tenant-protected tables: 26.
- **API:** provider: `POST /webhooks/twilio/voice`, `/voice/dial`, `/voice/status`, `/sms`, `/sms/status`. Under
  `/api/v1/t/:tenantId`: `phone-numbers` (list, add, change, remove), `recovery-settings`, `calls` (list, detail),
  `suppressions` (list, add, remove).
- **Jobs:** `telephony.recover-call`, `messaging.send`.
- **Configuration:** `CHANNEL_PROVIDER` (`mock` by default), `PUBLIC_API_URL`, `TWILIO_ACCOUNT_SID`,
  `TWILIO_AUTH_TOKEN`, `WHATSAPP_ENABLED`, all documented in `.env.example`. Choosing `twilio` without the three
  values it needs stops the process at start-up.
- **Checks:** Prettier clean, ESLint 0 problems, TypeScript 0 errors, 645 tests in 35 files passed in 60 seconds (44
  new API tests, 15 adapter tests, 26 database tests, 11 shared rule tests, 13 web tests, 2 configuration tests),
  schema and migrations in sync, API, worker and web builds succeeded. One earlier run of the web tests failed five
  tests while the machine stalled (a 419-second run); the rerun and the final full run passed. The signature code
  reproduces the example value published in Twilio's documentation. Not run: anything against a real Twilio
  account, real phones, or WhatsApp.
- **Acceptance (all automated):** a wrong, missing, foreign or tampered signature answers 403 on all five routes
  and stores nothing; the same call events delivered three times, and the jobs run again, give one call, one lead
  and one text; a missed call inside the rules sends one text through the mock; replies switched off, test mode
  with a non-test number, channel off, unknown country, opted-out caller, and quiet hours each send nothing and
  record the reason; STOP adds an opt-out, confirms once and blocks later replies, also when it arrives between
  queueing and sending; START removes it; a delivery report adds a record and leaves the text and send time
  unchanged; an event addressed to another business's number cannot touch the first business's call; send latency
  is stored per message and nothing is promised about it.
- **Security checks (all automated):** each business sees only its own numbers, calls, conversations, messages,
  delivery records, opt-outs and provider events, and the database refuses rows that point across businesses; the
  called-number scope reveals one row, cannot write, rejects anything that is not a phone number, and does not
  carry over to the next transaction on the same connection; a number registered by one business cannot be added,
  changed or removed by another, and the refusal reads the same whoever owns it; dispatchers can read calls and
  record opt-outs but cannot change numbers or reply settings; technicians and analysts see none of it; values
  placed in call instructions are escaped; provider errors carry no credential; message text and phone numbers stay
  out of the audit log and the application log.
- **Known limitations:**
  - Not verified with a real provider. `docs/TELEPHONY_TEST_CHECKLIST.md` lists the 16 checks to run with real
    phones first.
  - No voicemail and no call recording.
  - Team members cannot write a text to a customer yet. Inbound texts appear on the lead's history only. The inbox
    arrives in Phase 6.
  - An ordinary inbound text gets no automatic answer yet.
  - Quiet hours use the business's time zone, not the customer's. A reply held back by quiet hours is not sent
    later.
  - WhatsApp is switched off and its template messages are not built.
  - Numbers are entered by hand. Buying a number or setting its webhook addresses through the provider's API is
    not built.
  - One Twilio account for the whole platform. Per-business sub-accounts are not built.
  - A message left "outcome unknown" is shown on the call, but nobody is notified.
  - Provider events are kept indefinitely. A retention job is not built.
  - Rate limits count per API process, like the others.
  - The web screens use the interim design tokens. No approved design files were provided.
- **Git:** branch `feature/phase-05-telephony`, commit `feat(telephony): add idempotent missed-call recovery`.
- **Next:** Phase 6, inbox, AI conversation and human takeover.

## Phase 6: inbox, AI conversation and human takeover (2026-12-11)

- **Outcome:** customer texts and website chats arrive in one inbox. When a business switches the assistant on, it
  asks the service's required questions, checks the postal code against the service area and produces a job brief;
  a person can take over at any moment. Everything was built and tested with a rule-based stand-in for the model.
  No real model was called, because no Anthropic credentials were provided.
- **Features:** LC-06, MR-05, MR-06, MR-09, MR-11, AI-04, AI-07, AI-11, AI-14, AI-15, DB-04 and DB-14 done. MR-12,
  AI-01, AI-02, AI-03, AI-05, AI-06, AI-08, AI-09, AI-10, AI-12 and AI-13 partial: the flow, storage and safety rules
  are tested, but how well a real model reads customers has not been measured.
- **Decisions:**
  - The model describes; code decides. The model returns one structured reading of the conversation (intent,
    service, urgency, answers, confidence, a short acknowledgement). Which question comes next, whether the address
    is covered, when the lead is qualified and when a person takes over are fixed rules in
    `packages/core/src/ai/turn.ts`.
  - The instructions sent to the model are fixed text. What a business configured and what a customer wrote travel
    in a separate JSON document, described to the model as data.
  - Danger words are matched in code on every customer message before any model is called. A match sends the fixed
    safety message, hands the conversation to a person and calls no model.
  - Model output is validated against a schema. Invalid output is retried once with the validation problem named;
    after that the conversation is marked for a person and nothing is sent or changed.
  - The model's own words reach a customer only as a short acknowledgement, and only if they contain no price, no
    confirmed booking, no promise, no link and nothing about its set-up. Otherwise fixed wording is sent. Questions,
    the AI disclosure, the handover and closing messages are always fixed wording.
  - The model has three read-only lookups (service area, opening hours, service details). The business comes from
    the conversation, never from the request. Anything else is refused and recorded.
  - The assistant takes the conversation's lock, checks again after the model answers, and discards its answer if a
    person took over, paused it or closed the conversation in the meantime.
  - The assistant is off for every business until switched on. `AI_PROVIDER` defaults to `mock`; a real model is
    used only when `anthropic` is chosen and a key is present.
  - The Anthropic adapter uses the official SDK, schema-constrained output, a cached system prompt and low effort.
    It turns on the API's server-side fallback, so a request the model declines is re-run on a fallback model in the
    same call.
  - Per run, only enumerated fields, token counts and timing are stored. The model's free text is not kept, apart
    from the summary shown to staff and the message that was sent.
  - A website chat is opened by a random token held in the visitor's browser tab and sent in a header. Only its
    hash is stored. Website chat messages need no provider and skip the text-message send gate.
  - A staff reply takes the conversation over. Staff replies to phones pass the same send gate as other messages,
    and a refusal is shown on the message.
  - Found while testing: "Yes" from a customer was treated as an opt-in keyword and never reached the assistant.
    START words now count as opt-in only for someone who had opted out.
  - Live updates are polling, not a push channel. It needs no extra infrastructure at this size.
- **Files:** `packages/shared/src/conversations.ts`; `packages/db/src/schema/{ai,telephony}.ts`;
  `packages/core/src/ai/{provider,mock,anthropic,factory,prompt,tools,turn}.ts`,
  `packages/core/src/conversations/{inbox,outbound,webchat}.ts`, `packages/core/src/messaging/messages.ts`,
  `packages/core/src/jobRegistry.ts`; `apps/api/src/routes/conversations.ts`; `apps/worker/src/handlers.ts`;
  `apps/web/src/pages/inbox/{InboxPage,ConversationPage}.tsx`, `apps/web/src/pages/public/ChatPage.tsx`,
  `apps/web/src/pages/setup/AssistantPage.tsx`.
- **Database:** migration `0005_conversations_ai` adds `qualification_states`, `ai_runs` and `ai_tool_calls`
  under forced row-level security; adds status, assistant mode, review flag and reason, assignee, lead, unread
  count and preview to `conversations`, and allows a website chat to have no phone number; adds `author` to
  `messages`, filled in for existing rows. Applied to `quotering` and `quotering_test`. Tenant-protected
  tables: 29.
- **API:** under `/api/v1/t/:tenantId`: `conversations` (list, counts, assignees, detail, `messages`,
  `ai-mode`, `assignee`, `status`, `read`). Public: `POST /api/v1/public/b/:slug/chat`, and
  `GET` and `POST /api/v1/public/b/:slug/chat/messages`.
- **Jobs:** `ai.turn`, `conversation.follow-up`.
- **Configuration:** `AI_PROVIDER` (`mock` by default), `ANTHROPIC_API_KEY`, `AI_MODEL`
  (`claude-opus-5-5` by default), documented in `.env.example`. Choosing `anthropic` without a key stops the
  process at start-up. New dependency: `@anthropic-ai/sdk`.
- **Checks:** Prettier clean, ESLint 0 problems, TypeScript 0 errors, 715 tests in 40 files passed in 49 seconds (26
  new API tests, 11 AI unit tests, 13 shared rule tests, 7 database tests, 13 web tests), schema and migrations in
  sync, API, worker and web builds succeeded. Not run: any request to a real model.
- **Acceptance (all automated, with the rule-based provider):** a scripted text conversation and a scripted website
  chat each reach "qualified" with a complete job brief and move the lead to qualified; output that does not fit
  the schema is retried once, then the conversation is marked for review with nothing sent and nothing changed; a
  message telling the assistant to ignore its instructions reaches the model only inside the conversation data, an
  unknown tool and a malformed argument are refused and recorded, and a reply repeating the set-up is replaced by
  fixed wording; a lookup naming another business's service is refused as not found; a danger message sends the
  fixed safety message, alerts a person and makes no model call; after a person writes, takes over or pauses, the
  assistant sends nothing, including an answer it was producing at that moment; with default configuration, and
  with a key but no explicit choice, the rule-based provider is used.
- **Security checks (all automated):** each business sees only its own conversations, qualification data, runs and
  tool calls, and the database refuses rows that point across businesses; another business's session gets 404 on
  every inbox route; technicians and analysts get 403; a chat token opens one chat in one business, a wrong or
  malformed token opens nothing, and the token is not stored; automated chat starts are dropped with the same
  answer as real ones; provider errors do not echo the request.
- **Known limitations:**
  - Reading quality with a real model is unmeasured. An evaluation set of real conversations is needed before the
    assistant is switched on for customers.
  - The Anthropic adapter was exercised with a stand-in client only. The server-side fallback is a beta feature of
    the API.
  - Danger words are a fixed list in English, Spanish and French plus the business's own. A danger described in
    other words relies on the model's urgency reading.
  - Photo questions are skipped in conversation; photo intake is Phase 8.
  - The assistant gives no prices and offers no appointment times yet (Phases 8 and 7). The two settings exist but
    have no effect.
  - The after-hours setting and the high-value threshold are stored but not applied yet.
  - No notification when a conversation needs a person; it shows in the inbox only.
  - A reminder that falls in quiet hours is not sent later.
  - The chat is a hosted page. There is no widget to embed in a business's own site.
  - A staff reply sent twice by a double request is stored twice; the button is disabled while sending.
  - The web screens use the interim design tokens.
- **Git:** branch `feature/phase-06-inbox-ai`, commit
  `feat(inbox): add unified inbox, AI qualification and human takeover`.
- **Next:** Phase 7, scheduling and handoff.

## Phase 7: scheduling and handoff (2026-12-16)

- **Outcome:** the office can book a visit for a lead at a time the system knows is free, move it, cancel it and
  record how it went. A technician sees their own visits with what the customer asked for. Customers who agreed are
  texted a confirmation and reminders. A business can connect a Google Calendar so scheduled visits appear there.
  Everything was built and tested with a stand-in calendar and the mock text sender. Nothing was run against a real
  Google account, because no credentials were provided.
- **Features:** BK-02, BK-04, BK-05, BK-07 to BK-11, BK-13 to BK-15 and DB-09 done. BK-01, BK-03, BK-06, BK-12, IN-06
  and DB-07 partial (see traceability notes).
- **Interruption:** the work was written on 2026-12-11 and the session ended before it was finished. On 2026-12-16
  the backend, its tests and the five web pages were found complete but the pages were not reachable: no routes, no
  navigation entries, no way from a lead to the booking form, and no web tests. Those were added, and the whole phase
  was checked again from scratch before this entry was written.
- **Decisions:**
  - The built-in calendar is the source of truth. An external calendar receives copies; QuoteRing never reads it.
  - Free times are computed in `packages/shared/src/scheduling.ts`, from opening hours, holidays, the length of the
    service, travel time around visits, the shortest notice, how far ahead bookings are taken, who is trained for the
    service, and the visits already scheduled. Times are worked out on the business's clock, so a 9:00 start stays
    9:00 across a clock change, and an hour that does not exist that day is not offered.
  - Double booking is refused by the database, not only by the code: an exclusion constraint forbids two scheduled
    visits of one technician that overlap. The service checks again inside the booking transaction and turns the
    database's refusal into "that time was just taken".
  - A booking carries a request key. The same key returns the visit made the first time.
  - A request outside the rules (outside hours or the service area, too soon, too far ahead, nobody trained) is
    refused or held for a person to approve, as the business chose. Nothing is sent to the customer while it is held.
    A double booking is always refused; it cannot be approved.
  - An emergency may be booked at any hour only for a service marked for emergencies.
  - Technicians reach the same routes as the office, and the services show them only visits assigned to them. Another
    technician's visit answers 404. A technician can record the outcome of their own visit and nothing else.
  - Texts about a visit need the customer's recorded agreement in every country and pass the send gate. A reminder
    is a job scheduled for its time; when it runs it checks that the visit is still scheduled at the same time.
  - Writing to an external calendar happens in a job, after the booking is saved. A failure leaves the visit marked
    "waiting"; the job retries five times, then marks it "failed" for a person to retry. A job every ten minutes
    queues again anything left waiting longer than 15 minutes.
  - The Google connection asks for the narrowest scope that works (events QuoteRing itself creates). The refresh
    token is stored encrypted with AES-256-GCM under `CREDENTIALS_ENCRYPTION_KEY`, and is never returned by the API.
    The link to Google is valid once, for ten minutes, and is bound to the business; the return address is believed only after the person's session, membership and permission are checked.
- **Files:** `packages/shared/src/scheduling.ts`; `packages/db/src/schema/scheduling.ts`;
  `packages/core/src/scheduling/{appointments,calendar,sync,notify,factory}.ts`, `packages/core/src/jobRegistry.ts`,
  `packages/core/src/config.ts`; `apps/api/src/routes/scheduling.ts`; `apps/worker/src/handlers.ts`;
  `apps/web/src/pages/schedule/{SchedulePage,BookPage,AppointmentPage,TimePicker}.tsx`,
  `apps/web/src/pages/setup/BookingRulesPage.tsx`, `apps/web/src/lib/schedule.ts`.
- **Database:** migration `0006_scheduling` adds `appointments` and `calendar_connections` under forced row-level
  security with same-business foreign keys, the `btree_gist` extension and the no-double-booking constraint, and
  `scheduling_settings` on `business_profiles`. Applied to `quotering` and `quotering_test`. Tenant-protected
  tables: 31.
- **API:** under `/api/v1/t/:tenantId`: `scheduling-settings`, `appointments` (list, create), `appointments/slots`,
  `appointments/:id` (detail, `time`, `approve`, `cancel`, `outcome`, `calendar-retry`), `calendar-connection`
  (status, connect, disconnect). Outside it: `GET /api/v1/integrations/google/callback`.
- **Jobs:** `calendar.sync`, `calendar.reconcile` (every ten minutes), `appointment.reminder`.
- **Configuration:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `CREDENTIALS_ENCRYPTION_KEY`, documented in
  `.env.example`. Setting one Google value without the others, the key and `PUBLIC_API_URL` stops the process at
  start-up. With none set, Google Calendar is off and the page says so.
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors, 788 tests in 45 files passed (73 new: 22 API, 26 web, plus shared rule, adapter, database and worker tests), schema and migrations in sync, API, worker and web builds succeeded. The run took over twenty minutes because the development machine was almost out of memory; the tests themselves took 167 seconds. Not run: anything against a real Google account, and a live test in a browser.
- **Acceptance (all automated):** two requests at the same moment for one technician and time: exactly one is booked
  and the other is told the time was taken; with two free technicians both are booked, one each; offered times keep
  the business's clock across the change to summer time, and a time typed on a device in another zone is read on the
  business's clock; a request outside hours or the area, too soon, or with nobody trained is refused or held as
  configured, and a held request needs a person, and a technician when none is trained; a calendar failure leaves
  the visit saved and marked, is retried, and can be retried by hand; no confirmation or reminder goes out without
  agreement or after an opt-out; a moved visit is reminded at its new time and a cancelled one is not reminded.
- **Security checks (all automated):** each business sees only its own visits and calendar connection, and the
  database refuses rows that point across businesses; another business's session gets 404 on every scheduling route;
  analysts get 403, technicians get 403 on booking, moving, approving, cancelling and settings; a technician cannot
  open or close another technician's visit; the connect link cannot be used twice, by someone without the permission, from
  another business or without a session; the stored token is not readable without the key and never appears in a response;
  booking rules are validated.
- **Known limitations:**
  - Not verified with a real Google account. Before use: create the OAuth client, set the three values, connect,
    and confirm that booking, moving and cancelling a visit add, change and remove the entry.
  - Other events in an external calendar are not read, so a technician's private appointment does not block a time.
  - Technicians have no working hours or time off of their own; the business's opening hours apply to everyone.
  - The assistant does not offer times to customers yet, and customers cannot book, move or cancel by themselves.
    The "offer booking" assistant setting still has no effect.
  - An emergency booking alerts nobody. On-call notification needs the notification work that is still open.
  - Confirmations and reminders are texts only. A reminder that falls in quiet hours is not sent later.
  - The calendar is a week list, not a grid, and has no drag and drop.
  - No travel distance or route planning; travel time is one fixed number per business.
  - One external calendar per business, Google only.
  - The web screens use the interim design tokens.
- **Git:** branch `feature/phase-07-scheduling`, commit `feat(booking): add availability, booking and reminders`.
- **Next:** Phase 8, evidence and pricing.

## Phase 8: evidence and pricing (2026-12-17)

- **Outcome:** staff and customers can add photos and videos to a lead; a photo can be read by an image model, and
  what it reports stays "not reviewed" until a person confirms or corrects it. A business sets pricing rules, gets
  an indicative price range for a lead from them, and writes, approves and sends quotes that the customer accepts or
  declines on their own page. Everything was built and tested with in-memory file storage, a stand-in image reader
  and the mock text sender. No real bucket, model or phone was used, because no credentials were provided.
- **Features:** VI-02, VI-06, VI-07, VI-09, VI-10, PE-01 to PE-04, PE-06 to PE-08, PE-10 to PE-12, PE-14, DB-08 and
  DB-10 done. VI-01, VI-03, VI-04, VI-05, VI-08, PE-05, PE-09, PE-13 and DB-13 partial (see traceability notes).
- **Interruption:** the backend was written and tested on 2026-12-16, when the session stopped at a usage limit. The
  web pages and their tests were written later that day. On 2026-12-17 the remaining items were closed (file storage
  settings in `.env.example`, formatting, one lint error, these notes) and the whole phase was checked again from
  scratch before this entry was written.
- **Decisions:**
  - The price calculation is plain arithmetic on whole cents in `packages/shared/src/pricing.ts`. It reads no clock,
    random number or model, so the same inputs and rules always give the same range.
  - Pricing rules are numbered versions. Saving rules adds a version; an estimate and each version of a quote keep
    the version they were made with. The application role may add rule versions, estimates and quote versions but
    cannot change or delete them (grants, as for the audit log).
  - An estimate is a range or "needs an inspection" with reasons: an item priced only after inspection, required
    intake questions still open, a postal code outside the zones when the business chose so, or nothing priced. It is
    always marked indicative, with a fixed notice. Only a quote is a firm price.
  - The zone comes from the lead's postal code. A zone or postal code sent with the request is ignored.
  - A quote above the business's limit cannot be sent until someone with `quotes:approve` has approved that version.
    Changing a quote adds a version, drops the approval and withdraws the customer's link.
  - The customer's page is opened by a random token in the link. Only its hash is stored; the token travels to the
    API in a header, so it stays out of addresses and logs. A draft has no link. A decision can be made once.
  - A file is trusted for nothing it says about itself: its type is read from its first bytes and must match the
    declared type; size limits depend on the kind; an image must have a readable size.
  - Links to files are signed, expire after a few minutes and open one file.
  - The image reading has a strict shape. A field outside it (a diagnosis, a cause, a repair, a price) makes the
    reading invalid, and a text that names a price or a verdict is discarded. Certainty is "possible" or "likely";
    there is no "certain". A reviewer's correction is held to the same rules.
  - Texts carrying a quote link or an upload link pass the send gate. When a text is held back, staff still get the
    link to pass on by hand, and are told why the text was not sent.
  - A business chooses how long files are kept (30 days or more, or until removed). A daily job removes older files
    and keeps a record that each existed.
- **Files:** `packages/shared/src/{pricing,evidence}.ts`; `packages/db/src/schema/{pricing,evidence}.ts`;
  `packages/core/src/pricing/{rules,quotes}.ts`, `packages/core/src/evidence/{evidence,storage,vision}.ts`,
  `packages/core/src/ai/{provider,mock,anthropic}.ts`, `packages/core/src/{config,jobRegistry}.ts`;
  `apps/api/src/routes/{pricing,evidence}.ts`; `apps/worker/src/{handlers,main}.ts`;
  `apps/web/src/pages/quotes/{QuotesPage,QuotePage,QuoteLines}.tsx`, `apps/web/src/pages/setup/PricingRulesPage.tsx`,
  `apps/web/src/pages/leads/EvidenceSection.tsx`, `apps/web/src/pages/public/QuoteViewPage.tsx`.
- **Database:** migration `0007_evidence_pricing` adds `pricing_rule_versions`, `estimates`, `quotes`,
  `quote_versions`, `evidence_items` and `evidence_requests` under forced row-level security with same-business
  foreign keys, and `evidence_settings` on `business_profiles`. Applied to `quotering` and `quotering_test`.
  Tenant-protected tables: 37.
- **API:** under `/api/v1/t/:tenantId`: `pricing-rules` (read, save, `versions`), `estimates`,
  `leads/:id/estimates`, `quotes` (list, create, detail, revise, `request-approval`, `approve`, `send`), evidence
  upload, list, review, removal and photo requests, `evidence-settings`. Public: `GET /api/v1/public/b/:slug/quote`
  and `POST .../quote/decision`, the customer's upload page, and `GET /api/v1/files/:tenantId/:evidenceId` for
  signed links.
- **Jobs:** `quote.follow-up`, `evidence.analyse`, `evidence.purge` (daily).
- **Configuration:** `FILE_STORAGE` (`local` by default), `FILE_STORAGE_DIR`, `S3_ENDPOINT`, `S3_REGION`,
  `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `FILE_URL_SIGNING_KEY` (required in production), documented
  in `.env.example`. Choosing `s3` without its four values stops the process at start-up.
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors, 904 tests in 52 files passed, API, worker and web builds succeeded. Found while finishing: three response types the API tests use were not exported, and two configuration tests predated the production rule for `FILE_URL_SIGNING_KEY`; both fixed, and a test for that rule added. Not run: anything against a real bucket, model or phone, and a live test in a browser.
- **Acceptance (all automated):** the same inputs and rule version give the same range, and an old estimate keeps
  its rules after they change; boundary cases for the minimum charge, zero quantity, the highest complexity, an
  unknown zone and a missing required answer; a file of the wrong type, with bytes that do not match its declared
  type, or too large is refused, and a link stops working after a few minutes; a reading with a diagnosis or a price
  is refused, from the model and from a reviewer, and an unusable photo produces a request for another; a quote
  above the limit cannot be sent without approval; every estimate carries the indicative notice.
- **Security checks (all automated):** each business sees only its own rules, estimates, quotes and files, and the
  database refuses rows that point across businesses and any change to a stored rule version, estimate or quote
  version; another business's session gets 404 on every pricing and evidence route; analysts and technicians cannot
  price or quote, a dispatcher cannot approve or change rules, and a technician sees only the files of a lead they
  have a visit for; a quote or upload link opens one thing in one business, a wrong or expired one opens nothing,
  and a draft cannot be opened by a guessed link; an upload link takes ten files and no more, also when they arrive
  together.
- **Known limitations:**
  - Not verified against real services: S3 storage (request signing reproduces the published examples only), image
    reading by a real model, and text delivery.
  - Photos sent as picture messages (MMS or WhatsApp media) are not taken in. Customers send photos through the link.
  - Videos are stored and shown; nothing reads them. Photos are not scanned for malware and are not resized.
  - Materials are one amount typed per estimate. There is no materials list and no markup rule.
  - What a customer said about budget is kept on the job brief but is not compared with an estimate.
  - A quote is a web page. There is no PDF, no deposit and no payment (Phase 11). A quote is reminded of once.
  - A price in the pricebook still cannot be changed in place on screen.
  - The worker's three new handlers are thin wrappers around functions tested through the API tests; they have no
    separate test through the queue.
  - The web screens use the interim design tokens.
- **Git:** branch `feature/phase-08-evidence-pricing`, commit
  `feat(pricing): add evidence review and deterministic estimates`.
- **Next:** Phase 9, dashboard and analytics.

## Phase 9: dashboard and analytics (2026-12-17)

- **Outcome:** owners, office managers and analysts get a Reports page for a chosen period: calls and missed-call
  recovery, leads and how fast they were answered, qualification and booking, where leads came from and why they were
  lost, quotes, four separate money figures, visits per technician and what the assistant did. Lists can be downloaded
  as CSV and the summary as a PDF.
- **Features:** DB-01, DB-02, AN-01 to AN-05, AN-07, AN-08 and AN-14 done. AN-06, AN-11, AN-12 and AN-13 partial (see
  traceability notes).
- **Decisions:**
  - Every figure is a plain function in `packages/shared/src/analytics.ts`, fed facts read from the database, and
    defined in words in `docs/METRICS.md`. The two must agree.
  - A rate with nothing to divide by is `null` and shown as "No data yet". A period with nothing recorded shows an
    empty state instead of a page of zeros.
  - The four money figures (waiting for an answer, accepted, work completed, paid) are separate answers to separate
    questions. Nothing adds them up, and the API response schema is strict, so a response with a total beside them
    is refused. "Paid" is "not known" until a payment provider reports to QuoteRing; unknown is not zero. Nothing is
    called revenue.
  - Leads and calls recorded in test mode, and the quotes and visits of those leads, are left out.
  - The period is whole days on the business's own calendar, worked out with the same time-zone code as booking.
  - Figures are computed when the page is opened, from at most 50,000 rows per kind. No pre-computed tables yet.
  - Exports need `reports:export` (owners and office managers; analysts can read but not download), are written to
    the activity log with the list and the days but none of the content, hold names but no phone numbers or email
    addresses, and stop at 20,000 rows with a line saying so. A cell a spreadsheet would run as a formula gets a
    leading apostrophe.
  - The PDF is written by a small text-only writer in `packages/core/src/analytics/pdf.ts` (Helvetica, A4), so no
    rendering library or browser is needed.
- **Files:** `packages/shared/src/analytics.ts`; `packages/core/src/analytics/{reports,pdf}.ts`;
  `apps/api/src/routes/reports.ts`; `apps/web/src/pages/reports/ReportsPage.tsx`, navigation in
  `apps/web/src/layouts/AppLayout.tsx`; `docs/METRICS.md`.
- **Database:** no migration. Reports read existing tables under the business's row-level security.
- **API:** under `/api/v1/t/:tenantId`: `reports/summary`, `reports/export?dataset=leads|calls|quotes|visits`,
  `reports/summary.pdf`, each with `from` and `to`.
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors, 953 tests in 56 files passed (49 new: shared metric tests, PDF writer tests, 12 API tests, web tests), API, worker and web builds succeeded. One earlier run stalled for 40 minutes in ESLint while the machine was short of memory; it was stopped and run again. One web test failed once from load and passed on its own and in the final run. Not run: a live test in a browser.
- **Acceptance (all automated):** each figure has unit tests from fixture data and a written definition; the money
  figures are never added together, and the contract refuses a total; a business with no data gets an empty state and
  no rates; an export needs the permission, is audited, and escapes cells that start with `=`, `+`, `-`, `@`, a tab or a
  line break.
- **Security checks (all automated):** another business's session gets 404 on every report route and no session gets
  401; one business's leads never appear in another's summary or file; dispatchers and technicians get 403; analysts
  may read but get 403 on exports; a refused export leaves no audit entry.
- **Known limitations:**
  - "Paid" stays unknown until payments arrive in Phase 11. Lead-source cost and campaign figures also wait for it.
  - A lead counts by its current status: one qualified and later lost counts as lost.
  - No charts, no comparison with an earlier period, no figures by month or by service.
  - The assistant figures count what it did, not whether it read customers correctly.
  - Reports are computed on request. A large business will need pre-computed figures.
  - The web screens use the interim design tokens.
- **Git:** branch `feature/phase-09-analytics`, commit `feat(analytics): add operational dashboard and reports`.
- **Next:** Phase 10, CRM and integrations.

## Phase 10: CRM and integrations (2026-12-18)

- **Outcome:** an owner or office manager can connect Jobber so new leads are copied there as a client and a request,
  send signed notifications to the business's own systems when a lead arrives, a quote is decided or a visit is booked,
  and give the business's own servers keys to read and add leads through a public API. Every copy and notification is
  recorded with its outcome; failures show a reason and can be sent again without making a second copy. Everything was
  tested against recorded Jobber responses and a stand-in receiver. Nothing was run against a real Jobber account,
  because no credentials were provided.
- **Features:** IN-13, IN-15 and AD-14 done. IN-02 and IN-14 partial (see traceability notes).
- **Decisions:**
  - Events are written to an `outbound_events` table in the same transaction as the change they describe: a new lead
    (in `createLeadIn`, so every route that creates leads announces them), a quote the customer decided, a visit booked
    or approved. A job every minute claims each event once and turns it into deliveries and copy work, so nothing is
    announced that did not happen and nothing that happened is lost or handed on twice.
  - Event data holds ids and enumerated values only. A receiver looks details up through the public API.
  - The other system's id is stored as soon as it is known, for the client and for the request. A record that has one
    is changed or left alone, never created again; this is what makes replay safe. The customer's client is shared by
    all of that customer's leads.
  - Jobber rotates refresh tokens. The new one is stored in the same step, under a per-business lock, so two jobs
    cannot spend the same token. A refused refresh marks the connection broken and the page asks for a new connection.
  - Errors shown to people are our own words. Jobber's field errors are reduced to field names, so nothing a customer
    typed and no provider response is stored or shown.
  - Webhooks are signed with HMAC-SHA256 over `time.body`, carry a delivery id that stays the same across retries, are
    retried six times with growing pauses and then marked failed for a person to send again. Redirects are not
    followed. Addresses must be https on a named public host; the host is resolved before each send and a private,
    loopback or link-local address is never contacted.
  - API keys are random 32-byte values, shown once and stored as a SHA-256 hash. A new row-level security policy lets
    a transaction that presents a key's hash read that one key row, like the called-number and slug policies; it opens
    nothing else and allows no writing. Key routes read no cookie and need no CSRF header, and CORS does not allow
    the `Authorization` header, so keys cannot be used from a browser on another site.
  - The public API returns no phone numbers or email addresses. A lead added through it needs the caller's statement
    that the customer agreed to be contacted, recorded with source `api`.
  - The access rule for API keys is a fourth kind beside public, user, tenant and platform, so every route still
    declares who may call it.
- **Files:** `packages/shared/src/integrations.ts`, `packages/shared/src/leads.ts`;
  `packages/db/src/schema/integrations.ts`, `packages/db/src/{rls,tenancy}.ts`;
  `packages/core/src/integrations/{crm,connections,sync,events,webhooks,apiKeys,factory}.ts`, event recording in
  `packages/core/src/{leads/intake,pricing/quotes,scheduling/appointments}.ts`, `packages/core/src/{config,jobRegistry}.ts`;
  `apps/api/src/routes/integrations.ts`, `apps/api/src/plugins/access.ts`; `apps/worker/src/{handlers,main}.ts`;
  `apps/web/src/pages/integrations/IntegrationsPage.tsx`; `docs/INTEGRATIONS.md`.
- **Database:** migration `0008_integrations` adds `integration_connections`, `sync_records`, `outbound_events`,
  `webhook_endpoints`, `webhook_deliveries` and `api_keys` under forced row-level security with same-business foreign
  keys, and the `by_key_hash` read policy. `outbound_events` is also readable in platform scope, for the job that
  hands events on. Applied to `quotering` and `quotering_test`. Tenant-protected tables: 43.
- **API:** under `/api/v1/t/:tenantId`: `integrations`, `integrations/:provider/connect`, `integrations/:provider`
  (disconnect), `integrations/sync-records` and `.../:id/retry`, `webhooks` (list, add, remove), `webhooks/:id/deliveries`,
  `webhook-deliveries/:id/retry`, `api-keys` (list, make, revoke). Outside it:
  `GET /api/v1/integrations/jobber/callback`, and the public API `GET` and `POST /api/v1/ext/leads`.
- **Jobs:** `events.dispatch` (every minute), `integration.sync`, `webhook.deliver`.
- **Configuration:** `JOBBER_CLIENT_ID`, `JOBBER_CLIENT_SECRET`, documented in `.env.example`. Setting one without the
  other, `CREDENTIALS_ENCRYPTION_KEY` and `PUBLIC_API_URL` stops the process at start-up.
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors, 1013 tests in 61 files passed (60 new: 17 Jobber contract tests against recorded responses, 23 API tests, 7 database isolation tests, 6 shared rule tests, 7 web tests), migrations in sync, API, worker and web builds succeeded. Found while finishing: five lint findings and one type error in the new code, fixed; and the leads-list web test failed under full-suite load for the second time because a page loaded on demand took longer than Testing Library's one-second wait, so the wait was raised to five seconds for all web tests. Not run: anything against a real Jobber account, a real webhook receiver, and a live test in a browser.
- **Acceptance (all automated):** contract tests with recorded payloads for creating and changing a client, creating a
  request, exchanging a code, refreshing (with rotation), Jobber's field errors, `THROTTLED` and 429, 401, 5xx and
  timeouts; a failed copy shows its reason and sending it again makes no second client or request; dispatch run
  twice at once hands an event on once; credentials are never returned after saving and are stored encrypted;
  webhooks are signed (the test recomputes the HMAC), retried, and can be sent again by hand; API keys are stored as a
  hash and see only their own business.
- **Security checks (all automated):** each business sees only its own connections, copies, events, addresses,
  deliveries and keys, and the database refuses rows that point across businesses; another business's session gets
  404 on every integration route, including by naming its records; dispatchers, technicians and analysts get 403;
  the connect link works once, for ten minutes, for a signed-in person with the right in that business; a missing,
  malformed, unknown, revoked or out-of-scope key is refused, a session does not open the public API, and a key stops
  working when its business is suspended; the key-hash scope reveals one row, cannot write, and does not carry over to
  the next transaction; webhook addresses on private networks are never contacted.
- **Known limitations:**
  - Not verified with a real Jobber account; `docs/INTEGRATIONS.md` lists the steps to check first.
  - Only leads go to Jobber. Quotes, visits and later changes to a lead are not copied, and nothing is read back.
  - If Jobber creates a record but its answer is lost, sending again can create a second one; Jobber's API offers no
    idempotency key to prevent it.
  - Housecall Pro, Workiz, ServiceTitan, Cal.com and QuickBooks are not built; they would implement the same adapter.
  - The public API covers leads only. There is no outbound webhook for a lead's later changes.
  - The webhook host check happens just before sending; a host that changes its address between the check and the
    connection is not caught.
  - The API key rate limit counts per API process, like the others.
  - The web screens use the interim design tokens.
- **Git:** branch `feature/phase-10-integrations`, commit
  `feat(integrations): add integration framework and first CRM adapter`.
- **Next:** Phase 11, growth: follow-up, reviews, payments and attribution.

## Phase 11: growth: payments, reviews, campaigns and attribution (2026-12-18)

- **Outcome:** a business can connect its own Stripe account and ask customers to pay accepted quotes; a payment counts
  as paid only when Stripe confirms it, and the Reports "Paid" figure now shows real money. Customers with a completed
  visit are asked for a review, all of them, whatever they think of the work, and can tell the business privately how
  it went. Owners and office managers can send campaigns to past customers who agreed to marketing, see who was left
  out and why, and follow replies, bookings, payments and cost per booked job. Leads from calls and texts carry the
  label of the number that was rung, so tracking numbers are reported like web campaigns. Everything was tested with a
  recorded Stripe stand-in and the mock text sender; nothing was run against a real Stripe account.
- **Features:** MK-02, MK-05 to MK-09, MK-11, AN-06 (from Phase 9), AN-09 and AN-10 done. IN-09, MK-10 and MK-12
  partial. LC-07, LC-08, LC-11, IN-08, IN-11, IN-12, MK-03 and MK-04 deferred: each needs an app approved by Meta or
  Google, or an inbound email provider, and cannot be built and tested honestly without one (see traceability notes).
- **Decisions:**
  - Each business connects its own Stripe account with a restricted key and its own webhook secret. Money never passes
    through a platform account, and QuoteRing never sees a card. A Stripe Connect platform would avoid typing keys but
    makes QuoteRing a party to every payment; it can be added later behind the same functions.
  - Stripe's notifications arrive at `/webhooks/stripe/:tenantId`. The body is kept as bytes because the signature
    covers them exactly, and it is checked with that business's own secret, with a five-minute tolerance, before
    anything in it is read. A payment is marked paid only when the notification names a page QuoteRing made for that
    business and the amount and currency match; a mismatch is recorded and audited, never paid. Each notification is
    stored once per business, so a repeat changes nothing. The page a customer returns to confirms nothing.
  - One open payment per quote, enforced by the database. A page is created with Stripe's idempotency key; if Stripe
    refuses, the request is withdrawn and the reason shown.
  - Review requests are queued when a visit is marked completed and decided when due: switched on, a review link set,
    the visit still completed, not a test lead, the customer not asked in the last 90 days, and the send gate's consent
    and opt-out rules. Nothing about the customer's feedback, rating or conversation is read. The feedback form is
    separate, its answers are for staff, and it shows the review link whatever the rating. This keeps clear of review
    gating, which review platforms forbid.
  - Campaigns are texts with purpose `marketing`: they need the customer's latest recorded answer to marketing to be
    yes, respect quiet hours, end with the opt-out sentence, reach at most 2,000 customers, and reach no customer who
    had a campaign message in the last 30 days. Two campaigns of a business are sent one after the other so the 30-day
    rule holds. The audience preview counts who is left out and why before anything is sent.
  - Campaign results count replies within 14 days, bookings within 30 and payments within 60 of sending, and say on
    screen that this is attribution by timing. Cost per booked job appears only when a cost was entered and something
    was booked.
  - A lead from a call or text takes the business number's label as its campaign. No new setting was added: naming a
    number "Spring flyer" is enough to track it.
  - Payments and review requests use their own message purposes (`payment_request`, `review_request`), which need the
    customer's agreement to be contacted.
- **Files:** `packages/shared/src/growth.ts`, `packages/shared/src/{analytics,integrations,leads,messaging}.ts`;
  `packages/db/src/schema/growth.ts`, `packages/db/src/schema/business.ts`;
  `packages/core/src/growth/{stripe,payments,reviews,campaigns}.ts`, `packages/core/src/analytics/reports.ts`,
  `packages/core/src/messaging/{messages,calls}.ts`, `packages/core/src/scheduling/{appointments,notify}.ts`,
  `packages/core/src/jobRegistry.ts`; `apps/api/src/routes/growth.ts`; `apps/worker/src/handlers.ts`;
  `apps/web/src/pages/campaigns/CampaignsPage.tsx`, `apps/web/src/pages/reviews/ReviewsPage.tsx`,
  `apps/web/src/pages/public/FeedbackPage.tsx`, `apps/web/src/pages/quotes/PaymentsCard.tsx`,
  `apps/web/src/pages/integrations/StripeCard.tsx`; `docs/{COMPLIANCE_NOTES,INTEGRATIONS,METRICS}.md`.
- **Database:** migration `0009_growth` adds `payment_connections`, `payments`, `payment_events`, `review_requests`,
  `campaigns` and `campaign_recipients` under forced row-level security with same-business foreign keys, and
  `review_settings` on `business_profiles`. Applied to `quotering` and `quotering_test`. Tenant-protected tables: 49.
- **API:** under `/api/v1/t/:tenantId`: `payment-connection` (read, save, remove), `payments` (list, ask),
  `review-settings`, `review-requests`, `campaigns` (list, create), `campaigns/preview`, `campaigns/:id` (results),
  `campaigns/:id/send`. Public: `GET` and `POST /api/v1/public/b/:slug/feedback`. Provider:
  `POST /webhooks/stripe/:tenantId`. New webhook event `payment.received`.
- **Jobs:** `review.request`.
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors, 1052 tests in 66 files passed (39 new: 16 API tests, 8 Stripe adapter tests, 4 database isolation tests, 6 shared rule tests, 5 web tests), migrations in sync, API, worker and web builds succeeded. Found while finishing: four API tests were wrong (a missing content type, a send job's outcome not counted, and a clock moved past the session lifetime) and were corrected; the reviews page copied loaded settings into state in an effect and now starts a form from them instead; a few type and lint findings were fixed. Not run: anything against a real Stripe account, real phones, and a live test in a browser.
- **Acceptance (all automated):** a campaign never reaches an opted-out customer, one without marketing consent, or
  one who heard from a campaign in the last 30 days; review requests go to an unhappy and a happy customer alike, and
  the review link is offered after a rating of 1; a payment is marked paid only from a verified notification, an
  unsigned, wrongly signed, stale or wrong-amount notification changes nothing, a repeat changes nothing, and the
  return page calls no API; cost per booked job appears only with cost data.
- **Security checks (all automated):** each business sees only its own payment settings, payments, notifications,
  review requests and campaigns, and the database refuses rows that point across businesses; a notification signed for
  one business cannot pay another's page; the Stripe key and secret are never returned and are stored encrypted;
  campaigns are written by owners and office managers, read by analysts, closed to dispatchers and technicians, and
  answer 404 to another business; a feedback link opens one request in one business.
- **Known limitations:**
  - Not verified with a real Stripe account; `docs/INTEGRATIONS.md` lists the checks to run in Stripe's test mode.
  - No refunds, deposits, partial payments or invoices. A refund made in Stripe is not reflected.
  - Reviews are requested by link only; QuoteRing does not read or answer reviews on Google.
  - Campaigns are texts only, sent at once (no scheduling), with no A/B testing and no email.
  - Meta and Google lead and conversion integrations and email capture are deferred, as listed above.
  - Campaign attribution is by timing within fixed windows, not by tracked links.
  - The web screens use the interim design tokens.
- **Git:** branch `feature/phase-11-growth`, commit `feat(growth): add follow-up, reviews, payments and attribution`.
- **Next:** Phase 12, hardening and production readiness.

## Phase 12: hardening and production readiness (2026-12-18)

- **Outcome:** businesses have plans with features and limits that the API enforces and the screens respect; a
  customer's personal data can be removed on request, files included; old provider records are cleaned up daily;
  the activity log can be downloaded; people can turn on two-step sign-in with an authenticator app; the platform can
  see every background queue, and a scraper can read metrics. A backup was taken and restored into a fresh database
  that passed smoke checks. Operations, security and launch documents are written.
- **Features:** AD-06, AD-07, AD-13, AD-15 and AD-16 done. AD-01, AD-05, AD-08, AD-10 and AD-17 partial (see
  traceability notes). AD-18 unchanged (templates are versioned data; no admin screen).
- **Decisions:**
  - Three plans (trial, starter, pro) are data in `packages/shared/src/plans.ts`: features (assistant, campaigns,
    integrations, payments, report downloads) and limits (people, counting open invitations; messages per calendar
    month). The platform sets a business's plan and per-feature overrides. New businesses start on trial with every
    feature.
  - A route names the feature it needs beside its permission, and the access check refuses with
    `feature_unavailable` after the permission check, so a role without the permission learns nothing about the plan.
    API-key routes check the feature too. The assistant stays silent for a business without it. The session lists each
    business's features so the screens hide what is left out.
  - A business's own transaction may update its tenants row (its name), so a database trigger refuses any change to
    the plan or overrides outside the platform scope. A refusal was proved by the tests.
  - The monthly message allowance is a send-gate rule (`plan_limit`), so every kind of message obeys it, except the
    confirmation of an opt-out, which is owed to the customer.
  - Removing a customer's data replaces their name, deletes their numbers, addresses and consent answers, blanks
    messages, notes, answers, addresses and file details, removes their files from storage, and records counts only.
    Leads, visits, quotes and payments remain with their amounts for the business's accounts; an opt-out remains so it
    can be honoured. One transaction: a storage failure undoes everything.
  - Two-step sign-in is TOTP as authenticator apps expect (HMAC-SHA1, 30 seconds, six digits), written out and
    checked against RFC 6238's test vectors. The secret is encrypted; each code works once; ten recovery codes are
    shown once and stored as hashes. After the password, a five-minute, five-try challenge stands between the
    password and the session. Turning it off needs the password and a code.
  - Metrics count requests by route pattern, never by path, so no id reaches them. The endpoint exists only with
    `METRICS_TOKEN` set and compares the token in constant time.
  - Backups are pg_dump custom-format files. The restore check restores into a new database and checks migrations,
    row-level security, that the application role sees nothing without a tenant, and row counts.
  - Subscriptions are set by hand. Charging businesses for QuoteRing (for example Stripe Billing) is not built.
- **Files:** `packages/shared/src/{plans,identity,errors,messaging}.ts`; `packages/db/src/schema/identity.ts`;
  `packages/core/src/identity/{plans,mfa,auth,tenants,platform}.ts`, `packages/core/src/privacy/{privacy,monitoring}.ts`,
  `packages/core/src/messaging/messages.ts`, `packages/core/src/ai/turn.ts`; `apps/api/src/routes/{operations,auth}.ts`,
  `apps/api/src/plugins/{access,metrics}.ts`; `apps/worker/src/handlers.ts`; `apps/web/src/pages/tenant/PlanPage.tsx`,
  `apps/web/src/pages/platform/JobsPage.tsx`, `apps/web/src/pages/TwoStepCard.tsx`,
  `apps/web/src/pages/leads/DeleteCustomerData.tsx`, `apps/web/src/pages/auth/LoginPage.tsx`;
  `scripts/{backup,restore-check,load-test}.ts`; `docs/{OPERATIONS,SECURITY_REVIEW,LAUNCH_CHECKLIST}.md`.
- **Database:** migration `0010_hardening` adds `plan` and `feature_overrides` to `tenants` with the
  `tenants_plan_guard` trigger, two-step sign-in columns on `users`, and the `mfa_challenges` and
  `mfa_recovery_codes` tables. Applied to `quotering` and `quotering_test`.
- **API:** `GET /api/v1/t/:tenantId/plan`, `DELETE .../contacts/:contactId`, `GET .../audit-events/export`;
  `POST /api/v1/auth/login/mfa`, `POST /api/v1/auth/mfa/{setup,enable,disable}` (sign-in now answers with a
  challenge when a code is needed); `PUT /api/v1/platform/tenants/:tenantId/plan`, `GET /api/v1/platform/jobs`;
  `GET /metrics`.
- **Jobs:** `data.retention` (daily).
- **Configuration:** `METRICS_TOKEN`, documented in `.env.example`. Scripts: `npm run db:backup`,
  `npm run db:restore-check`, `npx tsx scripts/load-test.ts`.
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors, 1078 tests in 70 files passed (26 new: 15 API tests, 4 web tests, 3 TOTP tests including the RFC 6238 vectors, 4 plan rule tests), migrations in sync, API, worker and web builds succeeded. Found while finishing: a trial limit of 10 people refused invitations in three older tests and was raised to 25, a more realistic trial; the audit export test assumed the test clock, but audit events take the database's clock; byte-order marks, an untyped test helper and a script without a module marker were fixed. Not run: a live test in a browser.
- **Other checks run:** `npm audit`: 0 critical, 0 high, 4 moderate, all in drizzle-kit's development-only esbuild
  (recorded exception in SECURITY_REVIEW.md). Restore drill: a 6.2 MB backup of the test database restored into a
  new database and passed every check, 10 seconds in total. Load test on the production build, locally, 20 in flight:
  `/healthz` 3,069 requests/s (p95 14 ms); a signed-in lead list 315 requests/s (p95 103 ms); no errors.
- **Acceptance:** a feature disabled by plan is refused by the API (403 `feature_unavailable`) and hidden on screen
  (tested); removing a customer's data removes personal data and files (tested); a restore from backup into a fresh
  database passes the smoke checks (run, above); no high or critical audit findings without a recorded exception;
  the launch checklist lists every open item with an owner.
- **Known limitations:**
  - No billing for QuoteRing itself; plans are set through the API, with no platform screen.
  - Feature flags are plan features with overrides. There is no general flag system for gradual roll-outs.
  - Rate limits and the sign-in pause are per process; a shared store is needed for several API processes.
  - No key rotation tool for `CREDENTIALS_ENCRYPTION_KEY`.
  - Two-step sign-in is optional for everyone, including platform administrators.
  - No distributed tracing; requests are followed by their id in the logs.
  - The full test suite was not run against the restored database; the restore check's smoke tests were.
  - The load test ran on a laptop, not on production-like hosting, and no targets were set.
  - Template administration has no screen.
  - The web screens use the interim design tokens.
- **Git:** branch `feature/phase-12-hardening`, commit `feat(platform): add subscriptions, flags and production readiness`.
- **Next:** Phase 13 is the future roadmap and is not built. The open launch items are in LAUNCH_CHECKLIST.md.

## Audit and fixes (2026-12-18)

- **Outcome:** the whole codebase was reviewed in four independent passes (security and tenant isolation, correctness
  of Phases 8 to 10, correctness of Phases 11 and 12, compliance, documents and accessibility). No finding was high
  severity. 23 findings were fixed, four were decided and documented instead; every one is listed in
  `docs/AUDIT_2026-12-18.md`.
- **Most important fixes:** the last message of each month's allowance was held back; wrong two-step codes were not
  limited per person; a customer paying by bank debit could pay twice; removing a customer's data left their name in
  Google Calendar and their links working; two Jobber clients could be created for one customer; a STOP after a manual
  opt-out was not recorded as the customer's own; the assistant's price and link filter missed common forms; the IPv6
  check for webhook addresses missed forms that reach private networks.
- **Also:** the earlier platform's name was removed from every document and setting. The reference folders are now
  matched by pattern (`nocode-backend-*`, `nocode-frontend-*`) in `.gitignore`, `.prettierignore` and
  `eslint.config.js`, and are still ignored (checked with `git check-ignore`).
- **Database:** migration `0011_audit_fixes` adds `mfa_failures` and `mfa_locked_until` to `users` and widens the plan
  guard trigger to a business's status. Applied to `quotering` and `quotering_test`.
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors, 1082 tests in 70 files
  passed (new regression tests for the allowance, the two-step lock, seats, downgrades, STOP, IPv6 forms and the reply
  filter), builds succeeded. Three existing tests were updated for intended changes in wording.
- **Git:** branch `feature/audit-fixes`, commit `fix(platform): resolve post-build audit findings`.

## Safety and messaging fixes (2026-12-22)

- **Outcome:** the 14 problems found in the second review of the whole platform were fixed.
- **Safety:** danger words are acted on in every message, with the assistant on or off; the team is emailed and the
  emergency contacts are texted in turn until one responds. Notifications for new leads, missed calls, visits, quotes and
  conversations that need a person are now sent.
- **Messages:** staff can record that a customer agreed to be contacted; night-time missed-call replies go out in the
  morning; a suspended business sends and answers nothing; whoever picks up a forwarded call presses 1, so voicemail no
  longer counts as an answer; every change to a visit the customer knows about is told to them.
- **Records and money:** a merge moves visits, quotes, conversations, payments and photos; calls and texts from a customer
  who booked join that work; one payment page per quote, the other closed at Stripe, and a second payment is flagged;
  removing a team member frees their leads or explains why they must stay.
- **Platform:** new numbers wait for approval; forwarding is limited to ordinary phones in the same country;
  `TRUST_PROXY_HOPS` must be stated in production; access is checked before a request body is read.
- **Database:** migration `0012_fix_first` adds `emergency_alerts`, `phone_numbers.approved_at` and two columns on
  `appointments`. It approves existing numbers and repairs earlier merges. Applied to `quotering_test` only.
- **Not verified:** nothing here has run against real Twilio or Stripe. Checks 17 to 20 in TELEPHONY_TEST_CHECKLIST.md need
  a real phone; what Twilio reports after a declined screening is not documented.
- **Known limitations:** platform administrators are not notified of waiting numbers. Numbers that already forwarded abroad
  keep doing so until changed. Estimates of merged customers stay on the old record and are found through their lead.

## Improvements to screens, behaviour and operations (2026-12-22)

- **Outcome:** the "Improve next" list from the second review.
- **Screens:** a lead shows its quotes, visits and conversations and has a "Send a text" button; owners see their public
  links; prices, services and locations can be changed; the overview shows what waits and today's visits; unread badge,
  phone menu, tap-to-call and map links; lists refresh themselves; a broken page offers to reload; quotes have search and
  paging; dispatchers see prices; four assistant settings without effect are hidden.
- **Technicians** add photos and notes, only for their own visits. They do not see the office's notes about the lead.
- **Behaviour:** a campaign that the plan or test mode would stop stays a draft; review requests wait for the morning; a
  quote keeps the currency it was made in; connecting Google Calendar copies visits already booked.
- **Operations:** account email is sent by the worker with retries, and its links are made when it is sent, so the queue
  holds none; a stopped worker shows in the console and in `/metrics`; dead jobs can be put back; people confirm their
  email address before inviting anyone or going live; two-step sign-in can be reset for someone who lost their codes.
- **Permissions:** new `evidence:add` (owner, office manager, dispatcher, technician); dispatchers gain `pricing:read`.
- **Database:** migration `0013_quote_currency` adds `quotes.currency` and fills it in. Applied to `quotering_test` only.
  `npm run db:migrate` also creates the new `account.email` queue, without which nobody can register.
- **Known limitations:** nobody is emailed when the worker stops, because the worker sends the email: a monitor must watch
  the metric. Email from the platform still needs a real mail server to be tested against.
