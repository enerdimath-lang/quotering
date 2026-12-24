# 20-point production and performance audit

Date: 2026-12-24. Branch `feature/audit-fixes`.

Four independent read-only reviews, one per category, each told to report only what it could show in the code with
a file and a concrete failure. Every finding below was then re-read in the code before it was fixed or recorded.
Ratings are for the state **before** the fixes in this audit; the last column says what was done.

Nothing was tested against real vendor accounts or production-like hosting. That limit is the same as in
[LAUNCH_CHECKLIST.md](../LAUNCH_CHECKLIST.md) and applies to every vendor finding here.

## Scorecard

| #   | Area                              | Before   | Result                                                        |
| --- | --------------------------------- | -------- | ------------------------------------------------------------- |
| 1   | Tenant isolation, IDOR            | PASS     | No finding                                                    |
| 2   | Authentication, sessions, tokens  | WARN     | Fixed; two notes open                                         |
| 3   | Webhooks and public endpoints     | WARN     | Open: upload memory                                           |
| 4   | Input validation, injection       | PASS     | One low note open                                             |
| 5   | Secrets and personal data in logs | CRITICAL | Fixed                                                         |
| 6   | N+1 and slow queries              | WARN     | Open: campaign send, payments list, worker throughput         |
| 7   | Missing indexes                   | WARN     | Fixed: 10 indexes                                             |
| 8   | Pooling and timeouts              | WARN     | Email timeout fixed; one open                                 |
| 9   | Unbounded payloads, leaks         | PASS     | Notes only                                                    |
| 10  | Caching, rate limits              | WARN     | Open: in-memory limits, repeated lookups                      |
| 11  | Idempotency                       | WARN     | Twilio case fixed; Google Calendar open                       |
| 12  | Retries and dead letters          | WARN     | Fixed                                                         |
| 13  | Graceful shutdown                 | WARN     | Fixed                                                         |
| 14  | Vendor resilience                 | WARN     | Email fixed; notes open                                       |
| 15  | Scheduled jobs                    | WARN     | Open: same root as 11                                         |
| 16  | Bundle size                       | WARN     | Fixed                                                         |
| 17  | Loading, empty and error states   | WARN     | Fixed                                                         |
| 18  | Forms, double submit              | PASS     | One gap fixed                                                 |
| 19  | Responsive layout, accessibility  | PASS     | Notes only                                                    |
| 20  | Deployment and observability      | WARN     | Request id fixed; container file added, untested; CSP written |

Before: 1 critical, 14 warnings, 5 passes. After: 0 critical; 7 areas still carry an open warning, listed under
"Open, with the reason" below.

## Fixed in this audit

### 5. A failed database statement wrote its values to the logs (CRITICAL)

The database layer reports a failed statement as `Failed query: <sql>` followed by every value bound to it. The
logger kept that text and masked only what looked like an email or a phone number. Any deadlock, timeout or dropped
connection on an insert would therefore have written customer names, message text, addresses and Argon2 password
hashes into the log store. The job queue also stores what a failed job throws, so the same text would have been kept
in the database.

- `packages/core/src/redact.ts`: for such an error the statement is kept (it holds placeholders only), the values
  and the copy of them in the stack are dropped, and the database's own reason is kept.
- `packages/core/src/jobs.ts`: what is thrown back to the queue is cleaned the same way.
- Test: `packages/core/test/logger.test.ts`.

### 2. Turning on two-step sign-in left other sessions signed in

Someone who turned it on because another device was signed in as them did not sign that device out. Enabling it now
ends every other session of the person, as changing the password already did (`packages/core/src/identity/mfa.ts`).
Test: `apps/api/test/hardening.test.ts`.

### 7. Ten indexes for queries that would read a business's whole table

Migration `0014_query_indexes`. All are led by `tenant_id`.

| Table                | Columns                 | What needed it                                               |
| -------------------- | ----------------------- | ------------------------------------------------------------ |
| `messages`           | `created_at`            | The month's message count, read for every message being sent |
| `conversations`      | `contact_id`; `lead_id` | A lead's and a customer's conversations                      |
| `appointments`       | `contact_id`; `lead_id` | Their visits; campaign results                               |
| `quotes`             | `contact_id`            | Their quotes; campaign audience                              |
| `calls`              | `lead_id`; `contact_id` | Their calls; copying a lead to another system                |
| `timeline_events`    | `lead_id`               | A lead's history; removing a lead                            |
| `webhook_deliveries` | `event_id`              | Daily removal of old events                                  |

The migration is not applied to any database by this audit except the test database, which the test run migrates.
Run `npm run db:migrate`. On a large table, creating an index blocks writes to it while it builds; these tables are
empty or small today.

### 8, 12, 14. Email could hang for minutes

The mail library waits minutes by default, while the job that sends account email may run for two. A send that
outlived its job was retried while still in flight, so the mail arrived twice and, for a confirmation or reset, the
first link was already dead. Connection, greeting and socket timeouts are now 10, 10 and 30 seconds
(`packages/core/src/identity/mailer.ts`).

### 11. A text Twilio accepted could be marked as failed

An accepted answer whose body could not be read was treated as "not sent", which invites staff to send again. It is
now "outcome unknown", like a lost answer (`packages/core/src/channels/twilio.ts`).

### 12. Two jobs could outlast their time limit

An assistant turn can call the model several times at up to 45 seconds each, and a photo reading fetches a file and
calls the model twice, both against a 120-second limit. The queue would start a second attempt beside the first. Both
limits are now 300 seconds (`packages/core/src/jobRegistry.ts`).

### 13. Shutdown could wait for ever, and a crash left no log line

- Both processes now leave after 25 seconds if a stuck request or transaction is holding shutdown.
- An unhandled rejection or exception is written as a structured log line before the process exits, instead of a raw
  stack on standard error.

`apps/api/src/main.ts`, `apps/worker/src/main.ts`.

### 16. One 726 kB file for everything

React, the router, the data library and the validation library were in the same file as the application, so every
release made returning visitors download all of it again. They are now separate files that keep their names between
releases (`apps/web/vite.config.ts`).

| File     | Before     | After  |
| -------- | ---------- | ------ |
| `index`  | 726 kB     | 62 kB  |
| `react`  | in `index` | 471 kB |
| `zod`    | in `index` | 92 kB  |
| `vendor` | in `index` | 38 kB  |

The total is about the same. What changes is how much is downloaded again after a release.

### 17, 18. Screens that failed silently

- **Conversation:** one failed background refresh replaced the whole conversation with an error and threw away a
  half-written reply. The conversation now stays, with a notice that it may be out of date.
- **Integrations:** a failed disconnect, "Send again", remove or revoke showed nothing. Each now shows the reason.
  "Send again" for a notification could be pressed twice; it now shows progress, as do remove and revoke.

### 20. Request id, container file, headers for the web app

- Every API response carries `X-Request-Id`, the same id as on the log lines and in error bodies.
- `Dockerfile` and `.dockerignore` added: two stages, production dependencies only, runs as a user that is not root,
  with a health check. **It has not been built**: Docker was not running where this was written.
- `docs/OPERATIONS.md` now gives the security headers the static host must send for the web app. There were none.

## Open, with the reason

Not fixed here because the change alters behaviour in a way that needs a decision, or cannot be verified without a
real vendor account.

| #      | Finding                                                                                                                                                                                                           | Why it waits                                                                                                 |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 3, 9   | Uploads are held whole in memory, up to 50 MB each, with no limit on how many at once. One upload link allows 30 requests in ten minutes, so about 1.5 GB.                                                        | Needs a cap on uploads in flight and a decision on what an over-limit customer sees.                         |
| 6      | Sending a campaign runs about 14 statements per recipient, up to 2,000 recipients, inside one web request and one transaction.                                                                                    | The fix is to move the fan-out into a job, which changes when "sent" is reported.                            |
| 6      | The payments list runs one extra query per row, and applies the status filter after taking 100 rows, so a filtered list can miss rows.                                                                            | A correctness bug in a list; needs its own change and test.                                                  |
| 6      | The worker handles one job at a time per queue with a two-second poll: about one text every two seconds. A 2,000-text campaign takes over an hour and delays every other business's texts.                        | Raising concurrency changes ordering that the campaign rules rely on.                                        |
| 8      | No limit on a transaction left idle. Two paths call file storage inside a transaction.                                                                                                                            | A limit would cut those paths off mid-way; they must move the storage calls out first.                       |
| 10     | Rate limits and the sign-in pause count per process.                                                                                                                                                              | Known; needs a shared store before a second API process ([BACKLOG.md](../BACKLOG.md)).                       |
| 10     | Each tenant request reads the tenant row in two separate transactions (membership, then plan).                                                                                                                    | Safe to merge, but touches the access check that guards every route.                                         |
| 11, 15 | A new Google Calendar entry is created without an id of our own. A timeout after Google saved it, or two sync jobs at once, leaves two entries. The queue's "one at a time" key has no effect on this queue type. | The fix (a fixed id, and treating "already exists" as an update) cannot be checked without a Google account. |
| 2      | Two-step sign-in can be set up before the email address is confirmed.                                                                                                                                             | Changes the sign-up flow.                                                                                    |
| 2      | Eight wrong passwords lock an address for 15 minutes even for the right password.                                                                                                                                 | A deliberate trade-off; recorded.                                                                            |
| 4      | An outgoing notification's host is checked, then resolved again when connecting. A host that changes its address in between is not caught.                                                                        | Low: https only, no redirects, answer discarded. Recorded in the phase log already.                          |
| 14     | No vendor's `Retry-After` is honoured; only the queue's own back-off applies.                                                                                                                                     | Works, but slower to recover than it could be.                                                               |
| 16     | Source maps are published with the web build.                                                                                                                                                                     | Decide whether the source may be public.                                                                     |
| 19     | Moving between pages does not move focus or change the page title for screen-reader users.                                                                                                                        | A small change; needs checking with a screen reader.                                                         |

## Checked and found sound

- **Tenant isolation.** Public links resolve the business from its slug only and then look the token up inside that
  business. File links are signed over business, file and expiry before anything is read. Raw SQL is parameterised
  throughout. Platform sweeps re-enter the business for each row.
- **Sessions and tokens.** `HttpOnly`, `SameSite=Lax`, `__Host-` and `Secure` on https, which production requires.
  Seven days idle, thirty absolute. Reset, confirmation and invitation tokens are hashed, single use and expiring.
- **Webhooks.** Twilio's signature is checked before any work, with a 64 kB limit. Stripe uses the raw bytes, a
  300-second tolerance, a constant-time comparison and stores each event once.
- **Public forms.** Each has its own rate limit and a 4 to 16 kB body limit, a trap field and a timing check.
- **Uploads.** The type is read from the bytes and must match what was declared; files are served with `nosniff`.
- **Exports.** Cells a spreadsheet would run as a formula are neutralised.
- **Outbound calls.** Twilio, Stripe, Google, Jobber, S3, outgoing notifications and the model all have explicit
  timeouts and tell a temporary failure from a permanent one.
- **Queue.** Every job has back-off, an expiry and a dead-letter queue shown in the platform console. A scheduled job
  runs once per tick however many workers run.
- **Lists.** Limited or cursor-paged. The in-memory stores are bounded.
- **Forms.** Buttons block a second press while a request is in flight; errors are tied to their fields.
- **Layout.** One column under 48rem with a labelled menu button; tables scroll inside a focusable region; a skip
  link; visible focus; status never by colour alone.

## Verification

Run on 2026-12-24 after the fixes, one step at a time because the machine was short of memory:

- Format check, lint and typecheck in all projects: passed.
- Tests: 1,149 of 1,149 in 75 files, run with three parallel workers.
- Builds of the API, the worker and the web app: succeeded.
- `npm run test:smoke` against the built API: 11 of 11.

An earlier full run on the overloaded machine took 53 minutes and one worker test, which waits 40 seconds for a
retried email, timed out. It passes on its own and passed in the run above.
