# Feature traceability

Status values: `planned`, `in progress`, `done`, `partial` (see notes), `deferred`. A feature is `done` only when its
test reference exists and passes. Updated at the end of every phase.

## ON: business onboarding and configuration

| ID    | Requirement                | Phase | Status  | Test reference                                                         | Notes                                                                               |
| ----- | -------------------------- | ----- | ------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| ON-01 | Business registration      | 2     | done    | `apps/api/test/auth.test.ts`, `apps/web/test/identity.test.tsx`        | Account, business and owner membership in one step                                  |
| ON-02 | Business profile           | 3     | done    | `apps/api/test/setup.test.ts`, `apps/web/test/setup.test.tsx`          | Profile, locations, time zone, currency                                             |
| ON-03 | Industry selection         | 3     | done    | `apps/api/test/setup.test.ts`                                          | Trade stored on the profile; drives the suggested template                          |
| ON-04 | Service template selection | 3     | done    | `apps/api/test/setup.test.ts`, `packages/core/test/templates.test.ts`  | Versioned data; applying again adds only what is missing                            |
| ON-05 | Service management         | 3     | done    | `apps/api/test/setup.test.ts`, `apps/web/test/setup.test.tsx`          | Services and intake questions                                                       |
| ON-06 | Service areas              | 3     | done    | `apps/api/test/setup.test.ts`, `packages/shared/test/business.test.ts` | Postal codes, postal areas and cities. No radius or map areas                       |
| ON-07 | Business hours             | 3     | done    | `apps/api/test/setup.test.ts`, `packages/shared/test/hours.test.ts`    | Weekly hours and holidays in the business time zone. No overnight spans             |
| ON-08 | Team management            | 3     | done    | `apps/api/test/setup.test.ts`, `apps/api/test/invitations.test.ts`     | Invitations and roles from Phase 2; skills per member added                         |
| ON-09 | Pricing configuration      | 3     | partial | `apps/api/test/setup.test.ts`, `packages/db/test/business-rls.test.ts` | Pricebook structure done; engine in 8                                               |
| ON-10 | AI configuration           | 3     | partial | `apps/api/test/setup.test.ts`                                          | Settings stored and validated; behaviour in 6                                       |
| ON-11 | Emergency configuration    | 3     | partial | `apps/api/test/setup.test.ts`                                          | Contacts, order and keywords stored; escalation itself in 6 and 7                   |
| ON-12 | Test mode                  | 3     | partial | `apps/api/test/setup.test.ts`, `apps/web/test/setup.test.tsx`          | Mode and activation checklist done; later phases must honour test mode when sending |

## LC: universal lead capture

| ID    | Requirement                         | Phase | Status   | Test reference                                                        | Notes                                                                                    |
| ----- | ----------------------------------- | ----- | -------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| LC-01 | Incoming call capture               | 5     | done     | `apps/api/test/telephony.test.ts`                                     | Twilio voice webhook. Calls are recorded once per provider call id                       |
| LC-02 | Missed-call detection               | 5     | done     | `apps/api/test/telephony.test.ts`                                     | Rang out, busy, caller hung up, or no phone to ring                                      |
| LC-03 | After-hours capture                 | 5     | done     | `apps/api/test/telephony.test.ts`                                     | Calls are marked as outside opening hours; separate wording and an off switch            |
| LC-04 | Voicemail capture and transcription | 5     | deferred |                                                                       | Not built. Recording needs its own notice and consent rules; see COMPLIANCE_NOTES.md     |
| LC-05 | Website form capture                | 4     | done     | `apps/api/test/leads.test.ts`, `apps/web/test/leads.test.tsx`         | Hosted request page at /r/:slug. Embedding on another site is not built                  |
| LC-06 | Website chat                        | 6     | done     | `apps/api/test/conversations.test.ts`, `apps/web/test/inbox.test.tsx` | Hosted page at `/c/:slug`. No widget to embed in another site yet                        |
| LC-07 | Facebook/Instagram Lead Ads         | 11    | planned  |                                                                       | Needs Meta app approval                                                                  |
| LC-08 | Google lead capture                 | 11    | planned  |                                                                       | Needs Google approval                                                                    |
| LC-09 | SMS capture                         | 5     | done     | `apps/api/test/telephony.test.ts`                                     | Inbound texts are stored, open a lead and appear on its history                          |
| LC-10 | WhatsApp capture                    | 5     | partial  | `packages/core/test/twilio.test.ts`                                   | Adapter reads and sends WhatsApp addresses. Off by flag; never run against a real sender |
| LC-11 | Email capture                       | 11    | planned  |                                                                       |                                                                                          |
| LC-12 | Referral lead capture               | 4     | done     | `apps/api/test/leads.test.ts`                                         | Referrer name on the form and on leads added by staff                                    |
| LC-13 | Lead source tracking                | 4     | done     | `apps/api/test/leads.test.ts`, `apps/web/test/leads.test.tsx`         | Source, campaign values, referrer and landing page per lead                              |
| LC-14 | Duplicate lead detection            | 4     | done     | `apps/api/test/leads.test.ts`, `packages/db/test/leads-rls.test.ts`   | Certain matches attach; uncertain ones go to review; nothing merges automatically        |
| LC-15 | Unified lead profile                | 4     | done     | `apps/api/test/leads.test.ts`, `apps/web/test/leads.test.tsx`         | One contact with all phones, emails, consent answers and requests                        |
| LC-16 | Lead timeline                       | 4     | done     | `apps/api/test/leads.test.ts`, `apps/web/test/leads.test.tsx`         | Requests, status changes, assignment, notes, merges. Messages and calls join in 5 and 6  |

## MR: missed-call recovery and communication

| ID    | Requirement                              | Phase | Status   | Test reference                                                                | Notes                                                                                                                |
| ----- | ---------------------------------------- | ----- | -------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| MR-01 | Automatic SMS                            | 5     | done     | `apps/api/test/telephony.test.ts`                                             | One text per missed call through the send gate. Real sending not run: mock sender only                               |
| MR-02 | WhatsApp follow-up                       | 5     | deferred |                                                                               | Missed-call replies use SMS only. WhatsApp needs approved templates                                                  |
| MR-03 | Existing-number forwarding configuration | 5     | partial  | `apps/web/test/telephony.test.tsx`                                            | Forward-to number per line and provider addresses shown. Carrier forwarding steps are in TELEPHONY_TEST_CHECKLIST.md |
| MR-04 | Two-way messaging                        | 5     | partial  | `apps/api/test/telephony.test.ts`                                             | Texts in both directions are stored per conversation. Staff cannot write a reply yet (Phase 6)                       |
| MR-05 | Unified inbox                            | 6     | done     | `apps/api/test/conversations.test.ts`, `apps/web/test/inbox.test.tsx`         | Text, WhatsApp (when enabled) and website chat in one list. Refreshes by polling                                     |
| MR-06 | Automatic follow-ups                     | 6     | done     | `apps/api/test/conversations.test.ts`                                         | One reminder per conversation, through the send gate. Off until a delay is set                                       |
| MR-07 | Smart retry                              | 5     | partial  | `apps/api/test/telephony.test.ts`                                             | A temporary refusal is retried with backoff. An unknown outcome is never resent                                      |
| MR-08 | Customer identification                  | 5     | done     | `apps/api/test/telephony.test.ts`                                             | Callers and senders are matched to contacts by number, within one business                                           |
| MR-09 | Conversation history                     | 6     | done     | `apps/api/test/conversations.test.ts`, `apps/web/test/inbox.test.tsx`         | Every message with its author and delivery state. Last 200 shown                                                     |
| MR-10 | AI voice callback                        | 13    | deferred |                                                                               | Future roadmap                                                                                                       |
| MR-11 | Human takeover                           | 6     | done     | `apps/api/test/conversations.test.ts`, `apps/web/test/inbox.test.tsx`         | Take over, pause, hand back. An answer in progress is discarded                                                      |
| MR-12 | Multilingual communication               | 6     | partial  | `packages/shared/test/conversations.test.ts`, `packages/core/test/ai.test.ts` | English, Spanish and French fixed wording. Free text in other languages depends on the model and is unmeasured       |

## AI: conversation and qualification

| ID    | Requirement                   | Phase | Status  | Test reference                                                                      | Notes                                                                                                                                                                                  |
| ----- | ----------------------------- | ----- | ------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI-01 | Intent detection              | 6     | partial | `apps/api/test/conversations.test.ts`, `packages/core/test/ai.test.ts`              | Flow, storage and rules tested with the rule-based provider. Accuracy with a real model has not been measured                                                                          |
| AI-02 | Message understanding         | 6     | partial | `apps/api/test/conversations.test.ts`, `packages/core/test/ai.test.ts`              | Flow, storage and rules tested with the rule-based provider. Accuracy with a real model has not been measured                                                                          |
| AI-03 | Structured data extraction    | 6     | partial | `apps/api/test/conversations.test.ts`, `packages/core/test/ai.test.ts`              | Output is schema-validated, retried once, then sent to review. Flow, storage and rules tested with the rule-based provider. Accuracy with a real model has not been measured           |
| AI-04 | Dynamic questions             | 6     | done    | `apps/api/test/conversations.test.ts`, `packages/core/test/ai.test.ts`              | The next question is chosen in code from the service's required questions                                                                                                              |
| AI-05 | Service identification        | 6     | partial | `apps/api/test/conversations.test.ts`, `packages/core/test/ai.test.ts`              | Only a service of the same business is accepted. Flow, storage and rules tested with the rule-based provider. Accuracy with a real model has not been measured                         |
| AI-06 | Urgency detection             | 6     | partial | `apps/api/test/conversations.test.ts`, `packages/shared/test/conversations.test.ts` | Danger words are matched in code before any model. Other urgency levels: flow, storage and rules tested with the rule-based provider. accuracy with a real model has not been measured |
| AI-07 | Location verification         | 6     | done    | `apps/api/test/conversations.test.ts`                                               | Coverage is looked up from the business's service area, never taken from the model                                                                                                     |
| AI-08 | Customer type detection       | 6     | partial | `packages/core/test/ai.test.ts`                                                     | Flow, storage and rules tested with the rule-based provider. Accuracy with a real model has not been measured                                                                          |
| AI-09 | Budget qualification          | 6     | partial | `packages/core/test/ai.test.ts`                                                     | Stored in the customer's words when given. Never asked for. Flow, storage and rules tested with the rule-based provider. Accuracy with a real model has not been measured              |
| AI-10 | Customer sentiment indicators | 6     | partial | `apps/api/test/conversations.test.ts`, `packages/core/test/ai.test.ts`              | Distress hands over to a person. Flow, storage and rules tested with the rule-based provider. Accuracy with a real model has not been measured                                         |
| AI-11 | Missing information detection | 6     | done    | `apps/api/test/conversations.test.ts`, `packages/core/test/ai.test.ts`              | Open required questions are computed in code and shown on the job brief                                                                                                                |
| AI-12 | Conversation summary          | 6     | partial | `apps/api/test/conversations.test.ts`                                               | Stored and shown to staff. Flow, storage and rules tested with the rule-based provider. Accuracy with a real model has not been measured                                               |
| AI-13 | Lead classification           | 6     | partial | `apps/api/test/conversations.test.ts`                                               | Intent is stored; a completed brief moves the lead to qualified. No scoring yet                                                                                                        |
| AI-14 | Confidence scoring            | 6     | done    | `apps/api/test/conversations.test.ts`                                               | Stored per turn. Low confidence in a row hands over after the configured count                                                                                                         |
| AI-15 | Human escalation              | 6     | done    | `apps/api/test/conversations.test.ts`, `packages/shared/test/conversations.test.ts` | Danger, emergency, request for a person, complaint, distress, repeated misunderstanding, unusable output                                                                               |

## VI: photo and video intelligence

| ID    | Requirement                        | Phase | Status  | Test reference | Notes                                              |
| ----- | ---------------------------------- | ----- | ------- | -------------- | -------------------------------------------------- |
| VI-01 | Customer photo upload              | 8     | planned |                |                                                    |
| VI-02 | Video upload                       | 8     | planned |                | Stored and reviewable; no automated video analysis |
| VI-03 | Image understanding                | 8     | planned |                |                                                    |
| VI-04 | Possible visible damage indicators | 8     | planned |                | Observations, not diagnosis                        |
| VI-05 | Equipment identification           | 8     | planned |                | Only when visible                                  |
| VI-06 | Image quality check                | 8     | planned |                |                                                    |
| VI-07 | Additional photo request           | 8     | planned |                |                                                    |
| VI-08 | Observation summary                | 8     | planned |                |                                                    |
| VI-09 | Evidence management                | 8     | planned |                |                                                    |
| VI-10 | Contractor review                  | 8     | planned |                |                                                    |

## PE: pricing and estimation

| ID    | Requirement                    | Phase | Status  | Test reference | Notes               |
| ----- | ------------------------------ | ----- | ------- | -------------- | ------------------- |
| PE-01 | Service pricebook              | 8     | planned |                | Structure in 3      |
| PE-02 | Business pricing rules         | 8     | planned |                |                     |
| PE-03 | Location-based pricing         | 8     | planned |                |                     |
| PE-04 | Labor cost rules               | 8     | planned |                |                     |
| PE-05 | Material cost rules            | 8     | planned |                |                     |
| PE-06 | Job complexity rules           | 8     | planned |                |                     |
| PE-07 | Minimum service charges        | 8     | planned |                |                     |
| PE-08 | Deterministic price range      | 8     | planned |                |                     |
| PE-09 | Budget qualification           | 8     | planned |                |                     |
| PE-10 | Quote generation               | 8     | planned |                |                     |
| PE-11 | Quote approval                 | 8     | planned |                |                     |
| PE-12 | Quote history                  | 8     | planned |                |                     |
| PE-13 | Quote follow-up                | 8     | planned |                | Campaign form in 11 |
| PE-14 | Quote acceptance and rejection | 8     | planned |                |                     |

## BK: routing, booking and scheduling

| ID    | Requirement                | Phase | Status  | Test reference                                                                | Notes                                                                                                                                      |
| ----- | -------------------------- | ----- | ------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| BK-01 | Calendar integration       | 7     | partial | `apps/api/test/scheduling.test.ts`, `packages/core/test/calendar.test.ts`     | Built-in calendar is done. Google Calendar is write-only and tested against a stand-in, not a real account                                 |
| BK-02 | Availability checking      | 7     | done    | `packages/shared/test/scheduling.test.ts`, `apps/api/test/scheduling.test.ts` | From hours, holidays, durations, travel time, notice, skills and QuoteRing's own visits. Other events in an external calendar are not read |
| BK-03 | Appointment booking        | 7     | partial | `apps/api/test/scheduling.test.ts`, `apps/web/test/schedule.test.tsx`         | Staff book from a lead. The assistant does not offer times to customers yet                                                                |
| BK-04 | Rescheduling               | 7     | done    | `apps/api/test/scheduling.test.ts`, `apps/web/test/schedule.test.tsx`         | By staff. No customer self-service link                                                                                                    |
| BK-05 | Cancellation               | 7     | done    | `apps/api/test/scheduling.test.ts`, `apps/web/test/schedule.test.tsx`         | By staff, with a reason. No customer self-service link                                                                                     |
| BK-06 | Technician availability    | 7     | partial | `apps/api/test/scheduling.test.ts`                                            | From existing visits and skills. No personal working hours or time off per technician                                                      |
| BK-07 | Service-area validation    | 7     | done    | `apps/api/test/scheduling.test.ts`                                            | Postal code checked against the service area when booking                                                                                  |
| BK-08 | Technician skill matching  | 7     | done    | `apps/api/test/scheduling.test.ts`                                            |                                                                                                                                            |
| BK-09 | Job duration rules         | 7     | done    | `packages/shared/test/scheduling.test.ts`, `apps/api/test/scheduling.test.ts` | Per-service duration, a default, and travel time around visits                                                                             |
| BK-10 | Automated reminders        | 7     | done    | `apps/api/test/scheduling.test.ts`                                            | Text only, with consent, through the send gate. Not verified with a real provider                                                          |
| BK-11 | No-show tracking           | 7     | done    | `apps/api/test/scheduling.test.ts`, `apps/web/test/schedule.test.tsx`         | Recorded per visit. No report yet (Phase 9)                                                                                                |
| BK-12 | Emergency routing          | 7     | partial | `apps/api/test/scheduling.test.ts`                                            | An emergency for an eligible service can be booked at any hour. Nobody on call is alerted                                                  |
| BK-13 | Human handoff              | 7     | done    | `apps/api/test/scheduling.test.ts`, `apps/web/test/schedule.test.tsx`         | Requests outside the rules are held for a person to approve                                                                                |
| BK-14 | Technician pre-visit brief | 7     | done    | `apps/api/test/scheduling.test.ts`, `apps/web/test/schedule.test.tsx`         | Shown on the visit page. Not sent to the technician                                                                                        |
| BK-15 | Booking confirmation       | 7     | done    | `apps/api/test/scheduling.test.ts`                                            | Text only, with consent. No email confirmation                                                                                             |

## IN: CRM/FSM and external integrations

| ID    | Requirement             | Phase    | Status   | Test reference                                                            | Notes                                                                                                      |
| ----- | ----------------------- | -------- | -------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| IN-01 | Twilio                  | 5        | partial  | `packages/core/test/twilio.test.ts`, `apps/api/test/telephony.test.ts`    | Signatures, events and sending are implemented and unit tested. Not run against a real account             |
| IN-02 | Jobber                  | 10       | planned  |                                                                           | First CRM adapter (assumed)                                                                                |
| IN-03 | Housecall Pro           | after 10 | deferred |                                                                           | Same adapter interface                                                                                     |
| IN-04 | Workiz                  | after 10 | deferred |                                                                           | Same adapter interface                                                                                     |
| IN-05 | ServiceTitan            | after 10 | deferred |                                                                           | Needs partner access                                                                                       |
| IN-06 | Google Calendar         | 7        | partial  | `apps/api/test/scheduling.test.ts`, `packages/core/test/calendar.test.ts` | Adapter, OAuth flow and encrypted token storage tested with a stand-in. Needs Google credentials to verify |
| IN-07 | Cal.com                 | after 7  | deferred |                                                                           | Same calendar interface                                                                                    |
| IN-08 | Google Business Profile | 11       | planned  |                                                                           | Only what official APIs allow                                                                              |
| IN-09 | Stripe                  | 11       | planned  |                                                                           |                                                                                                            |
| IN-10 | QuickBooks              | after 11 | deferred |                                                                           |                                                                                                            |
| IN-11 | Meta Lead Ads           | 11       | planned  |                                                                           | Behind a flag                                                                                              |
| IN-12 | Google Ads              | 11       | planned  |                                                                           | Behind a flag                                                                                              |
| IN-13 | Webhooks                | 10       | planned  |                                                                           |                                                                                                            |
| IN-14 | Public API              | 10       | planned  |                                                                           |                                                                                                            |
| IN-15 | Integration monitoring  | 10       | planned  |                                                                           |                                                                                                            |

## MK: marketing, growth and retention

| ID    | Requirement                  | Phase | Status  | Test reference                                                      | Notes                                    |
| ----- | ---------------------------- | ----- | ------- | ------------------------------------------------------------------- | ---------------------------------------- |
| MK-01 | UTM tracking                 | 4     | done    | `apps/api/test/leads.test.ts`, `packages/shared/test/leads.test.ts` | Captured and stored; reporting in 10     |
| MK-02 | Call source attribution      | 11    | planned |                                                                     |                                          |
| MK-03 | Meta conversion tracking     | 11    | planned |                                                                     | Behind a flag                            |
| MK-04 | Google offline conversions   | 11    | planned |                                                                     | Behind a flag                            |
| MK-05 | Lead source reports          | 11    | planned |                                                                     |                                          |
| MK-06 | Estimate follow-up campaigns | 11    | planned |                                                                     |                                          |
| MK-07 | Seasonal campaigns           | 11    | planned |                                                                     |                                          |
| MK-08 | Customer reactivation        | 11    | planned |                                                                     |                                          |
| MK-09 | Review requests              | 11    | planned |                                                                     | Sent regardless of sentiment             |
| MK-10 | Google review integration    | 11    | planned |                                                                     | Link-based unless API access is approved |
| MK-11 | Customer feedback            | 11    | planned |                                                                     |                                          |
| MK-12 | Marketing performance        | 11    | planned |                                                                     |                                          |

## DB: contractor dashboard and business management

| ID    | Requirement             | Phase | Status  | Test reference                                                                                       | Notes                                                                                      |
| ----- | ----------------------- | ----- | ------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| DB-01 | Dashboard overview      | 9     | planned |                                                                                                      |                                                                                            |
| DB-02 | Recovered leads         | 9     | planned |                                                                                                      |                                                                                            |
| DB-03 | Missed calls            | 5     | done    | `apps/web/test/telephony.test.tsx`                                                                   | Calls page with outcome filter and the fate of each reply                                  |
| DB-04 | Live inbox              | 6     | done    | `apps/web/test/inbox.test.tsx`                                                                       | List refreshes every 15 seconds, an open conversation every 5. No push channel             |
| DB-05 | Lead management         | 4     | done    | `apps/api/test/leads.test.ts`, `apps/web/test/leads.test.tsx`                                        | List with filters, search and paging; detail; status; assignment; notes                    |
| DB-06 | Customer management     | 4     | partial | `apps/api/test/leads.test.ts`, `apps/web/test/leads.test.tsx`                                        | Customer shown on the lead with duplicate review. No separate customer list or editing yet |
| DB-07 | Job management          | 7     | partial | `apps/api/test/scheduling.test.ts`, `apps/web/test/schedule.test.tsx`                                | A visit and its outcome. No separate job record with parts, time or invoices               |
| DB-08 | Quote management        | 8     | planned |                                                                                                      |                                                                                            |
| DB-09 | Appointment management  | 7     | done    | `apps/api/test/scheduling.test.ts`, `apps/web/test/schedule.test.tsx`                                | Week list, not a grid. Technicians see their own visits                                    |
| DB-10 | Photo inspection viewer | 8     | planned |                                                                                                      |                                                                                            |
| DB-11 | Team management         | 3     | done    | `apps/api/test/setup.test.ts`, `apps/web/test/identity.test.tsx`                                     | Team page from Phase 2 plus skills                                                         |
| DB-12 | Service management      | 3     | done    | `apps/api/test/setup.test.ts`, `apps/web/test/setup.test.tsx`                                        |                                                                                            |
| DB-13 | Pricing management      | 8     | partial | `apps/api/test/setup.test.ts`, `apps/web/test/setup.test.tsx`                                        | Add, list and remove prices; engine and editing in place in 8                              |
| DB-14 | AI settings             | 6     | done    | `apps/api/test/setup.test.ts`, `apps/web/test/setup.test.tsx`, `apps/api/test/conversations.test.ts` | Includes the on/off switch and the reminder delay                                          |
| DB-15 | Notification settings   | 3     | partial | `apps/api/test/setup.test.ts`                                                                        | Preferences stored; sending in later phases                                                |
| DB-16 | Business settings       | 3     | done    | `apps/api/test/setup.test.ts`, `apps/web/test/setup.test.tsx`                                        |                                                                                            |
| DB-17 | Location management     | 3     | done    | `apps/api/test/setup.test.ts`                                                                        | Add and remove on screen; edit through the API                                             |

## AN: analytics and revenue intelligence

| ID    | Requirement                | Phase | Status  | Test reference | Notes                                  |
| ----- | -------------------------- | ----- | ------- | -------------- | -------------------------------------- |
| AN-01 | Missed-call recovery rate  | 9     | planned |                |                                        |
| AN-02 | First response time        | 9     | planned |                |                                        |
| AN-03 | Lead qualification rate    | 9     | planned |                |                                        |
| AN-04 | Booking conversion rate    | 9     | planned |                |                                        |
| AN-05 | Quote conversion rate      | 9     | planned |                |                                        |
| AN-06 | Verified recovered revenue | 9     | planned |                | Only from verified payment or CRM data |
| AN-07 | Estimated pipeline value   | 9     | planned |                | Never summed with other values         |
| AN-08 | Lost-lead analysis         | 9     | planned |                |                                        |
| AN-09 | Campaign performance       | 11    | planned |                |                                        |
| AN-10 | Cost per booked job        | 11    | planned |                | Only when cost data exists             |
| AN-11 | Technician performance     | 9     | planned |                |                                        |
| AN-12 | AI performance             | 9     | planned |                |                                        |
| AN-13 | Revenue reports            | 9     | planned |                |                                        |
| AN-14 | CSV/PDF export             | 9     | planned |                |                                        |

## AD: admin, security and platform management

| ID    | Requirement                  | Phase | Status  | Test reference                                                                    | Notes                                                                                     |
| ----- | ---------------------------- | ----- | ------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| AD-01 | Platform admin               | 2     | partial | `apps/api/test/platform.test.ts`                                                  | Role granted by CLI only; console lists, suspends, disables. Extended in 12               |
| AD-02 | Multi-tenant management      | 2     | done    | `apps/api/test/platform.test.ts`, `apps/api/test/tenant-isolation.test.ts`        | Suspend and reactivate, with reason and audit                                             |
| AD-03 | User management              | 2     | done    | `apps/api/test/roles.test.ts`, `apps/api/test/invitations.test.ts`                | Invite, change role, pause, remove                                                        |
| AD-04 | Role-based access            | 2     | done    | `apps/api/test/roles.test.ts`, `apps/api/test/access.test.ts`                     | Five roles; every route declares its permission                                           |
| AD-05 | Subscription management      | 12    | planned |                                                                                   |                                                                                           |
| AD-06 | Usage management             | 12    | planned |                                                                                   |                                                                                           |
| AD-07 | Audit logs                   | 2     | partial | `apps/api/test/audit.test.ts`                                                     | Append-only log and tenant view. Search and export in 12                                  |
| AD-08 | API security                 | 2     | partial | `apps/api/test/auth.test.ts`, `apps/api/test/access.test.ts`                      | Sessions, CSRF, rate limits, fail-closed routes. Webhook signing in 4                     |
| AD-09 | Data isolation               | 2     | done    | `packages/db/test/identity-rls.test.ts`, `apps/api/test/tenant-isolation.test.ts` | Row-level security plus API checks; migration fails on an unprotected table               |
| AD-10 | Data encryption              | 12    | planned |                                                                                   | Credential encryption from 7                                                              |
| AD-11 | Consent management           | 5     | partial | `apps/api/test/telephony.test.ts`                                                 | Consent is checked in the send gate. No screen to view or change a customer's consent yet |
| AD-12 | Opt-out management           | 5     | done    | `apps/api/test/telephony.test.ts`, `packages/db/test/telephony-rls.test.ts`       | STOP and START by text, manual opt-outs, list in Setup                                    |
| AD-13 | Data retention               | 12    | planned |                                                                                   | Evidence retention in 8                                                                   |
| AD-14 | Integration error monitoring | 10    | planned |                                                                                   |                                                                                           |
| AD-15 | Background job monitoring    | 12    | planned |                                                                                   | Queue from 1                                                                              |
| AD-16 | Backup and recovery          | 12    | planned |                                                                                   |                                                                                           |
| AD-17 | Feature flags                | 12    | planned |                                                                                   |                                                                                           |
| AD-18 | Template management          | 12    | partial | `packages/core/test/templates.test.ts`                                            | Four templates as versioned data; admin screens in 12                                     |
