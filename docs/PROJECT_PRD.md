# QuoteRing: project PRD (how it was built and how it works)

Last updated: 18 December 2026

This one file explains QuoteRing from start to finish: what the product is, where the work started, where it ended, how it works, how the code is organised, how it was built and checked, and what is left to do.

## 1. Summary

QuoteRing is a finished, tested web application that helps home-service businesses (plumbers, roofers, cleaners, heating and cooling) catch every customer enquiry and turn it into a paid job. It was built from an empty folder in 13 phases plus an audit, between 9 and 18 December 2026, and every phase is a separate, reviewable git commit.

In one sentence: when a customer calls or writes and nobody answers, QuoteRing records them, texts them back, can let an AI assistant ask the right questions, lets staff book a visit, price the job, send a quote, take payment and ask for a review, and shows the owner what all of it earned.

| Fact            | Value                                                                                                                                              |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Code            | One TypeScript monorepo: 3 apps (API, worker, web) and 4 shared packages                                                                           |
| Database        | PostgreSQL 17, 49 business-owned tables, all isolated per business                                                                                 |
| Automated tests | 1,082 tests in 70 files, all passing                                                                                                               |
| Commits         | Phase 0 to 12 plus the audit, one commit each, on stacked branches                                                                                 |
| Status          | Built and tested locally with stand-ins for outside services; not yet deployed or connected to real Twilio, Stripe, Jobber, Google or the AI model |

## 2. Starting point

The work started on 9 December 2026 with a product brief and a folder that held no QuoteRing code at all. The brief (`QuoteRing_Master_Prompts_Claude_Design_and_Code.md`) described the product, about 150 feature IDs (ON, LC, MR, AI, BK, VI, PE, IN, MK, DB, AN, AD) and a 13-phase roadmap.

What was in the folder:

- **Two existing codebases of an earlier no-code platform** (a backend and a frontend). They build apps at runtime from stored metadata. They had no telephony, texting, pricing, quoting or scheduling code, and had serious security problems: weak password hashing, the business id trusted from request headers, permission checks that allowed by default, and login tokens kept in the browser with no way to revoke them.
- **A local PostgreSQL server** with 13 existing databases, none of them for QuoteRing.
- **No credentials** for Twilio, Stripe, Google, Jobber or the AI model, and no approved design files.

The first decision (Phase 0, recorded as ADR-0001) was to build QuoteRing as a **new, standalone codebase** and keep the two existing folders as read-only reference, ignored by git. Fixing the old platform would have been a bigger and riskier job than building the product, and it could not give the per-business data isolation the product needs. QuoteRing never reads or writes the old platform's database.

Phase 0 produced only documents: the architecture, eight decision records (ADRs), the roadmap with acceptance criteria per phase, and a traceability file that tracks every feature ID to a test.

## 3. End point

On 18 December 2026 the product covers the whole journey from first contact to paid job and review, for many businesses at once, each seeing only its own data. Everything below is built, tested and committed.

| Area                | What a business can do                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Accounts and team   | Register a business, sign in (optionally with an authenticator app), invite people with one of five roles: owner, office manager, dispatcher, technician, analyst                                |
| Setup               | Business profile, services and their intake questions (from trade templates), service area, opening hours, pricebook, assistant settings, test mode until ready to go live                       |
| Leads               | A public request form, manual leads, duplicate detection with human review, full history per customer                                                                                            |
| Phone and text      | Calls ring the business; a missed call becomes a lead and the caller gets one text back if the rules allow; STOP and START handled                                                               |
| Inbox and assistant | Texts and website chats in one inbox; an AI assistant (off by default) asks the service's questions and hands over to a person at any time                                                       |
| Booking             | Free times from hours, skills and existing visits; no double booking; reminders; optional Google Calendar copy                                                                                   |
| Photos and pricing  | Customer photos through a link, optional AI description that a person confirms; pricing rules; indicative price ranges; quotes with approval, versions, and a customer page to accept or decline |
| Reports             | Missed-call recovery, response time, conversion, quotes, four separate money figures, per-technician and per-campaign results; CSV and PDF downloads                                             |
| Integrations        | New leads copied to Jobber; signed webhooks to the business's own systems; API keys and a public leads API                                                                                       |
| Growth              | Payments through the business's own Stripe account; review requests to every customer with a completed visit; campaigns to past customers who agreed to marketing                                |
| Platform            | Plans with features and limits; removing a customer's personal data on request; background job monitoring; metrics; backup and tested restore                                                    |

The documents that go with it are in the `docs` folder: architecture, decision records, phase log, feature traceability, compliance notes, metric definitions, integrations guide, operations guide, security review, launch checklist and the audit report.

## 4. How it works

A single enquiry moves through nine steps, and QuoteRing records each one so nothing is lost and every result can be counted.

```
 Customer calls / texts / fills the form / opens chat
                    |
                    v
 1. Enquiry arrives ---> 2. Lead recorded ---> 3. Fast first reply
                                                (text back, AI assistant
                                                 or a person)
                    +-----------------------------------+
                    v
 4. Visit booked ---> 5. Visit and price ---> 6. Quote sent
                                                    |
                    +-------------------------------+
                    v
 7. Paid (Stripe) ---> 8. Review asked ---> 9. Reports for the owner
```

1. **Enquiry arrives.** A customer calls the business's number, texts it, fills in the request form or opens the website chat. If a call is missed, QuoteRing notices.
2. **Lead recorded.** The customer is matched to an existing record by phone or email, or created new. Unclear matches go to a person instead of being merged automatically.
3. **Fast first reply.** A missed caller gets one text back if the send rules allow. If the business switched the assistant on, it asks the service's questions and checks the address; danger words or confusion hand the conversation to a person.
4. **Visit booked.** Staff pick a free time worked out from opening hours, skills and existing visits; the database refuses double booking. The customer gets a confirmation and reminders if they agreed.
5. **Visit and price.** The customer can send photos through a link; an AI description is only a suggestion until a person confirms it. The pricing rules give an indicative price range, never a firm price.
6. **Quote sent.** Staff write the quote; big quotes need approval first. The customer opens a private link and accepts or declines.
7. **Paid.** The customer pays on a Stripe page in the business's own Stripe account. It counts as paid only when Stripe confirms it.
8. **Review asked.** Some hours after a completed visit, every customer is asked for a review in the same words, at most once in 90 days.
9. **Reports.** The owner sees missed calls recovered, response times, conversion, quotes and money, and can download them.

Along the way, new leads can be copied to Jobber, the business's own systems can be told by webhook, and past customers who agreed to marketing can be sent campaigns.

## 5. How the code is organised

The code is one repository with three running programs that all use the same business-logic package and the same database, so a rule is written once and applies everywhere.

```
 +-------------+      +------------------+      +---------------------+
 |  Web app    | ---> |   API server     | <--- |  Outside services   |
 |  apps/web   |      |   apps/api       |      |  (via adapters)     |
 |  React      |      |   Fastify,       |      |                     |
 +-------------+      |   access checks  |      |  Twilio  calls/texts|
                      +------------------+      |  Stripe  payments   |
                               |                |  Jobber  lead copies|
                               v                |  Google Calendar    |
 +-------------+      +------------------+      |  AI model (Claude)  |
 |  Worker     | ---> |  Business logic  | ---> |                     |
 | apps/worker |      |  packages/core   |      +---------------------+
 | background  |      |  every rule +    |
 | jobs        |      |  the adapters    |
 +-------------+      +------------------+
        ^                      |
        |                      v
        |             +------------------+
        +-------------|  Database        |
     jobs waiting     |  PostgreSQL 17,  |
     to run           |  49 tables, each |
                      |  business walled |
                      |  off; job queue  |
                      +------------------+

 Shared by all three programs:
   packages/shared (rules and data shapes), packages/ui (screen parts),
   packages/db (tables, migrations, row-level security)
```

| Folder            | What it holds                                                                        | Example                                                      |
| ----------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| `apps/web`        | Every screen, for staff and for customers (request form, chat, quote page, feedback) | `pages/quotes/QuotePage.tsx`                                 |
| `apps/api`        | The web server: each address, who may call it, input checking                        | `routes/pricing.ts`, `plugins/access.ts`                     |
| `apps/worker`     | Background work: sending texts, reminders, calendar and Jobber copies, clean-up      | `src/handlers.ts`                                            |
| `packages/core`   | All business rules and the adapters to outside services                              | `messaging/messages.ts` (the send gate), `pricing/quotes.ts` |
| `packages/db`     | Database tables, migrations, row-level security                                      | `schema/*.ts`, `drizzle/0000` to `0011`                      |
| `packages/shared` | Rules and data shapes used by both server and screens: prices, metrics, schedules    | `pricing.ts`, `analytics.ts`                                 |
| `packages/ui`     | Reusable screen parts: buttons, fields, tables, alerts                               | `components/*.tsx`                                           |
| `scripts`         | Database setup and migration, backup, restore check, load test                       | `restore-check.ts`                                           |
| `docs`            | Architecture, decisions, phase log, guides                                           | `history/PHASE_LOG.md`                                       |

**The tools used:** TypeScript everywhere; React for screens; Fastify for the API; PostgreSQL 17 with Drizzle for the database; pg-boss for the job queue (inside PostgreSQL, so no extra server); Zod to check every input; Vitest for tests. Each choice and why is in `docs/adr`.

**How a request flows:** a staff click in the web app calls the API; the API checks the session, the business and the permission, then calls a function in `packages/core`; that function works inside a database transaction scoped to that one business. Anything slow or external (a text, a calendar copy) is put on the job queue in the same transaction, and the worker does it shortly after, retrying safely if it fails.

## 6. How it was built

The product was built one phase at a time, each phase on its own git branch stacked on the previous one, and committed only after the full check passed. The order follows the brief's roadmap: foundation first, then each part of the customer journey, then hardening.

| Phase                  | Dates     | What it added                                                                                                                | Tests after |
| ---------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------- |
| 0 Discovery            | 9 Dec     | Architecture, decisions, roadmap; no code                                                                                    | none        |
| 1 Foundation           | 9 Dec     | Monorepo, database, job queue, logging, API and web skeleton                                                                 | 73          |
| 2 Identity             | 10 Dec    | Accounts, businesses, roles, invitations, audit log                                                                          | 232         |
| 3 Onboarding           | 10 Dec    | Business setup, services, templates, hours, pricebook, test mode                                                             | 438         |
| 4 Leads                | 10 Dec    | Request form, leads, duplicates, customer history                                                                            | 536         |
| 5 Telephony            | 10 Dec    | Twilio calls and texts, missed-call recovery, send rules, opt-outs                                                           | 645         |
| 6 Inbox and AI         | 11 Dec    | Unified inbox, AI assistant, human takeover, website chat                                                                    | 715         |
| 7 Scheduling           | 11–16 Dec | Free times, booking, no double booking, reminders, Google Calendar                                                           | 788         |
| 8 Evidence and pricing | 16–17 Dec | Photos, AI photo description, pricing rules, estimates, quotes                                                               | 904         |
| 9 Analytics            | 17 Dec    | Reports page, metric definitions, CSV and PDF downloads                                                                      | 953         |
| 10 Integrations        | 18 Dec    | Jobber, webhooks, API keys and public API                                                                                    | 1,013       |
| 11 Growth              | 18 Dec    | Stripe payments, review requests and feedback, campaigns, call source tracking                                               | 1,052       |
| 12 Hardening           | 18 Dec    | Plans and limits, data removal, two-step sign-in, monitoring, metrics, backup and restore, operations and security documents | 1,078       |
| Audit                  | 18 Dec    | Four independent reviews; 23 findings fixed, 4 documented; earlier platform's name removed                                   | 1,082       |

### Rules every phase followed

1. Every new business-owned table gets database row-level security and a test proving another business cannot read or change it.
2. Every API route declares who may call it; the server refuses to start if one does not.
3. Every outside service (Twilio, Stripe, Jobber, Google, the AI model) is reached through an adapter with a stand-in, so everything can be tested without credentials, and nothing real is called without explicit settings.
4. No invented numbers on screen: a figure with no data shows "no data", never a zero.
5. A phase is done only when `npm run check` passes: formatting, lint, type checks, all tests and all builds. Results, decisions and limitations go into `docs/history/PHASE_LOG.md`; feature status into `docs/FEATURE_TRACEABILITY.md`.

### How it was checked

- **Automated tests** at four levels: pure rules (prices, metrics, schedules), database isolation, the API against a real test database, and the web pages in a simulated browser with an accessibility checker.
- **Real runs** where possible: a load test on the production build, and a backup restored into a fresh database.
- **An audit** after Phase 12: four reviewers read the whole codebase independently; every finding was checked against the code, fixed with a test or documented. The full list is in `docs/history/AUDIT_2026-12-18.md`.

## 7. Safety, privacy and compliance

The most important protections are enforced by the database or by one shared function, so a mistake in one screen cannot bypass them.

- **Each business sees only its own data.** PostgreSQL row-level security on all 49 business tables: even a forgotten filter in the code returns nothing from another business. A business that does not exist and one you do not belong to look the same (404).
- **One gate for every text message.** Before any text goes out, and again just before sending, one function checks: the business is live (test mode reaches only test numbers), the channel is allowed, the customer has not opted out, the right consent exists, quiet hours, frequency limits and the plan's monthly allowance. A blocked message is stored with its reason and never sent later.
- **The AI describes; code decides.** The assistant only reads the conversation. Which question comes next, whether the address is covered, and when a person takes over are fixed rules. It cannot send prices, links, promises or bookings; danger words stop it before any AI call; a person can take over at any moment. It is off until a business switches it on.
- **Money is only real when confirmed.** A payment counts as paid only from Stripe's signed notification with the right amount. Reports keep four money figures separate and never add them up; "paid" shows as unknown until Stripe is connected.
- **Reviews are not gated.** Every customer with a completed visit is asked in the same words; private feedback never decides who is asked.
- **Secrets stay secret.** Passwords use Argon2id; sessions, links and API keys are stored only as hashes; outside credentials are encrypted; none are shown again after saving. Logs hide phone numbers, emails, tokens and message text.
- **Privacy.** A customer's personal data (name, numbers, messages, notes, photos) can be removed on request; amounts of quotes and payments stay for the accounts. Old provider records are removed on a schedule. The activity log cannot be changed by the application.

The detailed rules are in `docs/COMPLIANCE_NOTES.md` and `docs/SECURITY_REVIEW.md`. They describe what the product does; they are not legal advice, and counsel should review them for each market.

## 8. What is verified and what is not

Everything inside QuoteRing is tested automatically; everything that depends on an outside account has only been tested against stand-ins, because no credentials were provided.

| Part                                        | Verified how                                                                                | Not yet verified                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Business rules, data isolation, permissions | 1,082 automated tests passing                                                               | -                                                                                               |
| Web screens                                 | Simulated-browser tests, 35 accessibility checks                                            | A person clicking through it in a real browser; a screen-reader check                           |
| Twilio calls and texts                      | Signature code matches Twilio's published example; stand-in sender                          | Real phones and a real Twilio account (16-step checklist in `docs/TELEPHONY_TEST_CHECKLIST.md`) |
| AI assistant and photo reading              | Rule-based stand-in model; safety rules tested                                              | How well the real model reads real customers (needs an evaluation set)                          |
| Stripe, Jobber, Google Calendar             | Recorded responses and stand-ins                                                            | Real test accounts (steps in `docs/INTEGRATIONS.md`)                                            |
| Performance                                 | Local load test: 3,069 requests/s on the health check, 315/s on a signed-in page, no errors | Real hosting; no targets were set                                                               |
| Backup and restore                          | A backup restored into a fresh database and passed its checks                               | The full test suite against the restored copy                                                   |
| Dependencies                                | `npm audit`: 0 critical, 0 high; 4 moderate in a development-only tool                      | -                                                                                               |

## 9. Next steps

The code is ready for review; launching needs hosting, real accounts and some legal and product decisions. The full list with owners is in `docs/LAUNCH_CHECKLIST.md`.

- [ ] Review the work and approve merging it into `main` (one command merges every phase, because the branches are stacked)
- [ ] Choose hosting: PostgreSQL 17 with point-in-time recovery, file storage, HTTPS; set the production secrets
- [ ] Run the real-service checks: Twilio with real phones, then Stripe, Jobber and Google Calendar with test accounts
- [ ] Build an evaluation set of real conversations and measure the AI assistant before switching it on for any business
- [ ] Wire up monitoring alerts, nightly backups and a weekly restore check
- [ ] Register for business texting where required (A2P 10DLC in the US) and have counsel review the message wording and consent rules
- [ ] Approve the visual design (the screens use interim styling) and run a manual accessibility check
- [ ] Decide how businesses pay for QuoteRing (plans are set by hand today)
- [ ] Commission an outside penetration test

## 10. Glossary

| Term                     | Meaning                                                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant                   | One business using QuoteRing. Many tenants share the system; each sees only its own data                                                           |
| Lead                     | One request for work from a customer                                                                                                               |
| Contact                  | A customer of one business, with their phone numbers and emails                                                                                    |
| Row-level security (RLS) | A PostgreSQL feature that filters every query to the current business inside the database itself                                                   |
| Send gate                | The one function every outgoing text passes, which enforces consent, opt-outs, test mode, quiet hours and limits                                   |
| Test mode                | A new business's state: texts reach only its listed test numbers until it goes live                                                                |
| Job queue                | Background work (sending texts, reminders, syncing) stored in PostgreSQL and run by the worker                                                     |
| Adapter / stand-in       | The code that talks to an outside service, and a fake version of it used for testing                                                               |
| Webhook                  | A message one system sends another when something happens (Twilio and Stripe send them to QuoteRing; QuoteRing sends them to a business's systems) |
| Idempotency              | Doing something twice has the same effect as once, so retries never duplicate a lead, message or payment                                           |
| Monorepo                 | One repository holding several apps and packages that share code                                                                                   |
| ADR                      | Architecture decision record: a short document explaining one decision and why                                                                     |
| Phase log                | `docs/history/PHASE_LOG.md`, the record of what each phase delivered, decided and checked                                                          |
| TOTP                     | The six-digit codes from an authenticator app used for two-step sign-in                                                                            |
