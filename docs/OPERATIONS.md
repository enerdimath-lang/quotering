# Operations

How to deploy, run, back up, restore and watch QuoteRing. Written for whoever runs it; each step names the command.
Nothing here has been run against a production environment yet: no hosting was chosen in this build. Where a step was
run locally, the result is stated.

## What runs

| Process  | Command                         | Notes                                                                                                 |
| -------- | ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| API      | `node apps/api/dist/main.js`    | Stateless. Run two or more behind a load balancer with TLS. Health: `/healthz`; readiness: `/readyz`. |
| Worker   | `node apps/worker/dist/main.js` | Runs jobs and schedules. One is enough; more share the queue safely (pg-boss locks each job).         |
| Web      | static files in `apps/web/dist` | Serve over HTTPS from any static host or CDN, with the API on the same site or listed in CORS.        |
| Database | PostgreSQL 17                   | The only stateful service. Holds data, sessions and the job queue (`pgboss` schema).                  |
| Files    | a folder, or an S3 bucket       | Photos and videos. Use S3 (`FILE_STORAGE=s3`) when more than one API process runs.                    |

## Headers for the web app

The web app is static files, so its security headers come from whatever serves them, not from the API. Set these
on the static host or CDN for every response:

```
Content-Security-Policy: default-src 'self'; connect-src 'self' https://<the API host>; img-src 'self' data: blob: https://<the API host>; media-src 'self' blob: https://<the API host>; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Strict-Transport-Security: max-age=31536000; includeSubDomains
```

Leave out `https://<the API host>` when the API is served from the same origin. `frame-ancestors` stops another site
putting the app in a frame; it cannot be set from inside the page, only as a header. This policy has not been run
against a deployment: load every screen once with the browser console open and widen it only where a line is
refused. Do not publish the `*.map` files beside the build unless the source may be public.

The API also answers every request with `X-Request-Id`. It is the `reqId` on that request's log lines and the
`requestId` in an error, so a person reporting a problem can quote it.

## Container image

`Dockerfile` builds one image for the API and the worker (`node apps/worker/dist/main.js` as the command for the
worker, with the health check switched off, since the worker has no port). It was written without being built: build
it, start it, and run the smoke test against it before using it. Migrations are run from CI or a checkout, not from
the image.

## Configuration

Every setting is in `.env.example`, with what it does. The process refuses to start with a missing or malformed
value and names it without printing secrets. In production these are required: `DATABASE_URL`, `WEB_ORIGIN` (https),
`SMTP_URL`, `FILE_URL_SIGNING_KEY`, `TRUST_PROXY_HOPS`; `PUBLIC_API_URL` (it must be https in production, and Twilio, Google Calendar, Jobber
and Stripe all need it, though the process starts without it); and `CREDENTIALS_ENCRYPTION_KEY` to use Google
Calendar, Jobber, webhooks, Stripe or two-step sign-in. Keys are 32 random bytes in base64:

```
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Set `NODE_ENV=production` on both the API and the worker: without it none of the production checks run. The worker sends
all email, including sign-up and password-reset links, and needs `SMTP_URL` and `MAIL_FROM`; the API checks that
`SMTP_URL` is set but sends nothing itself.

`TRUST_PROXY_HOPS` is the number of proxies between the internet and the API, usually 1 behind one load balancer, and 0
when clients connect directly. Too low, and everyone shares the load balancer's address and so one sign-in limit: a few
wrong passwords lock everybody out. Too high, and a client can invent its address and avoid the limits. To check it, sign
in from two networks and compare the addresses in the activity log.

Keep secrets in the host's secret store, never in the repository. `CREDENTIALS_ENCRYPTION_KEY` cannot be changed
without re-encrypting stored credentials (a rotation script is not built): losing it means every business reconnects
its integrations and re-enrols two-step sign-in.

## Deploying a new version

1. Run `npm ci && npm run check` on the commit to deploy (CI does this on every push).
2. Take a backup: `npm run db:backup`.
3. Apply migrations with the privileged role: `npm run db:migrate`. It also installs new job queues and refuses to
   finish if any tenant-owned table lacks row-level security.
4. Start the new worker, then the new API processes; stop the old ones once `/readyz` answers 200 on the new.
5. Publish the new web build.
6. Run `npm run test:smoke -- https://<the API address>`. It reads and is refused, and changes nothing, so it is safe
   against production. Every line must say ok.

Migrations are written to work with the previous version still running (new columns have defaults, nothing is
renamed in place), so step 3 can run before step 4.

## Rolling back

- **Code:** deploy the previous build. Every migration so far only adds tables, columns, constraints and policies, so
  the previous code runs on the newer schema.
- **A migration that must be undone:** there are no down-migrations. Restore the backup taken in step 2 into a new
  database (below), point the API and worker at it, and accept the loss of writes since the backup; or write a forward
  migration that reverses the change. Prefer the forward fix.

## Backups and restore

```
npm run db:backup                       # writes backups/<database>-<time>.dump (pg_dump custom format)
npm run db:restore-check -- <file>      # restores into <database>_restore_check, checks it, removes it
```

The restore check restores into a new database and checks that every migration is recorded, that row-level security
is enabled and forced on every tenant-owned table, that the application role sees no business rows without a tenant,
and that row counts of the main tables match the source. Then it drops the copy (`--keep` leaves it).

**Restore drill, 2026-12-18 (local, test database):** `npm run db:backup -- --test` wrote a 6.2 MB file;
`npm run db:restore-check -- backups/restore-drill.dump --test` restored it and passed every check in 10 seconds in
total. The full test suite was not run against the restored copy; the checks above are the smoke test.

In production: use the managed database's point-in-time recovery as the first line (it gives minutes of data loss
instead of a day), and keep a nightly `db:backup` copied encrypted to storage in another account, kept 30 days. Run
the restore check against the latest nightly once a week and after every PostgreSQL upgrade. Uploaded files are not in
the database backup: turn on versioning for the S3 bucket.

Backups contain every business's customer data. Store them encrypted, restrict who can read them, and delete them
after the keeping period. A customer's data removed on request (`DELETE .../contacts/:id`) stays in older backups
until they age out; say so in the privacy notice.

## Watching it

- `GET /healthz` (process up) and `GET /readyz` (database reachable) for the load balancer.
- `GET /metrics`, Prometheus text, for a scraper that sends `Authorization: Bearer <METRICS_TOKEN>`. Without
  `METRICS_TOKEN` the address does not exist. It holds request counts and timings by route pattern and status class,
  jobs by queue and state, and process uptime; no tenant, user or customer data. Counters are per process.
- Platform console → **Background jobs**: every queue with waiting, running, retrying, failed and dead jobs. A dead
  job ran out of attempts: fix the cause, then **Try again** puts up to 100 at a time back in the queue. The page warns
  when no worker has answered for five minutes.
- `quotering_worker_last_seen_timestamp_seconds` in `/metrics`: when a worker last answered (every minute), 0 for never.
- Logs are JSON on standard output (Pino), one line per request and per job, with phone numbers, email addresses,
  tokens, message text and query strings redacted. Ship them to the host's log store.
- Alert on: `/readyz` failing; no worker for 5 minutes
  (`time() - quotering_worker_last_seen_timestamp_seconds > 300`), because nothing else reports it; HTTP 5xx above 1% for 5 minutes; p95 latency above 1 second for 10 minutes; any dead
  job; `messaging.send` waiting above 100 for 10 minutes; `events.dispatch` not completing for 10 minutes.

There is no distributed tracing yet. Every request carries an id (`requestId` in errors and logs) to follow it through
the logs.

## Runbook

| Symptom                                     | Look at                                                                    | Do                                                                                                                                                                                                                                                                     |
| ------------------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/readyz` fails                             | Database status, connection count                                          | Restore the database's availability. The API keeps answering `/healthz` and refuses work with 503.                                                                                                                                                                     |
| Texts not going out                         | Background jobs → `messaging.send`; message status in Calls                | `blocked` messages carry their reason (opt-out, consent, quiet hours, plan limit): nothing to fix. `unconfirmed` means the provider's answer was lost: a person checks with the customer; it is never resent automatically. Provider outage: wait; failed sends retry. |
| Leads not reaching Jobber                   | Integrations page: waiting, failed, reason                                 | "Connection stopped working": the business connects again. Failed records: **Send again** after the cause is fixed; nothing is copied twice.                                                                                                                           |
| Webhook receivers getting nothing           | Integrations → address → notifications                                     | Failed after six tries: fix the receiver and **Send again**. Check `events.dispatch` runs every minute.                                                                                                                                                                |
| Stripe payments stay "waiting"              | Payment events in the database; the business's Stripe dashboard → webhooks | Signature failures mean the business's webhook secret is wrong: they enter it again. Stripe retries its notifications for three days.                                                                                                                                  |
| A job queue keeps growing                   | Background jobs; worker logs                                               | Start another worker. Look for the job's error in the logs by its name.                                                                                                                                                                                                |
| Someone's account is being attacked         | Activity log (`auth.login_failed`, `auth.mfa_failed`)                      | Disable the user in the platform console, which ends their sessions; ask them to reset their password and turn on two-step sign-in.                                                                                                                                    |
| A business asks to delete a customer's data | -                                                                          | They do it themselves: lead → Customer → **Remove personal data** (owners and office managers). It is recorded in their activity log.                                                                                                                                  |
| A business must be stopped                  | -                                                                          | Platform console → Businesses → Suspend. Their members can no longer use it; API keys, texts, the assistant and call forwarding stop.                                                                                                                                  |
| A plan must change                          | -                                                                          | `PUT /api/v1/platform/tenants/:id/plan` as a platform administrator (no screen yet). Recorded in the business's activity log.                                                                                                                                          |

### Someone lost their authenticator app and recovery codes

1. Make sure it is really them, by a way you already know, such as calling the business's number. Whoever asks may be the
   attacker.
2. Platform console → Users → **Reset two-step sign-in**. They are signed out everywhere, told by email, and sign in with
   their password. Ask them to set the app up again.
3. For a platform administrator this works only on the server:
   `npm run platform:admin -- reset-two-step someone@example.com`. It is recorded in the audit log, and sends no email.

### Phone numbers waiting for approval

All businesses share one Twilio account, so a number a business adds does nothing until a platform administrator approves
it under Platform → Phone numbers. Approve it only when you know it was bought for that business. Reject removes it, so
its real owner can add it. There is no notification yet: check the page when a business signs up.

Calls can be forwarded only to an ordinary phone in the same country as the business number, because the platform pays for
the forwarded call.

## Keeping it alive

Nothing here is urgent on any one day, and all of it is what stops a working system from quietly becoming
unmaintainable. Put the dates in a calendar.

| When                   | What                                                                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Weekly (automatic)     | CI runs on a schedule, so a break caused by the outside world is seen within a week, not at the next change. Dependabot opens grouped update requests; merge them when CI passes.              |
| Monthly                | `npm audit --omit=dev`. Read the restore-check result. Look at the dead-letter counts in the platform console.                                                                                 |
| Every 6 months         | Check the model in `AI_MODEL` against the provider's retirement dates and move before the date. Check Twilio, Stripe, Google and Jobber change logs for the API versions in the adapter files. |
| Yearly                 | Rotate `METRICS_TOKEN`, SMTP and S3 credentials and the Twilio auth token. Re-run the load test. Re-read [SECURITY_REVIEW.md](SECURITY_REVIEW.md).                                             |
| Every Node.js LTS      | See below.                                                                                                                                                                                     |
| Every PostgreSQL major | A major version is supported for five years. Upgrade the test database first, run `npm test`, then production by dump and restore or `pg_upgrade`.                                             |

### Moving to a new Node.js release

The project runs on Node.js 22, which stops receiving fixes in April 2027. A new long-term-support release appears
every October in even years; move within its first year. The version is written in five places, and all must agree:

1. `.nvmrc` (read by CI and by version managers)
2. `engines.node` in `package.json` (with `.npmrc`, a wrong version refuses to install)
3. `target` in `apps/api/tsup.config.ts` and `apps/worker/tsup.config.ts`
4. `@types/node` in `package.json`
5. the "Requirements" line in `README.md`

Then `npm install`, `npm run check`, deploy to a test environment and run the smoke test. The one native dependency
is `@node-rs/argon2` (password hashing); it ships prebuilt binaries per platform, so confirm the new version installs
on the production operating system before the day.

### What would force a larger change

- More than one API process: rate limits need a shared store first ([BACKLOG.md](BACKLOG.md)).
- Sustained hundreds of jobs per second: revisit the queue ([ADR-0006](adr/0006-postgres-job-queue.md)).
- Reports slowing down: figures are computed on request from at most 50,000 rows per kind.
- A second product: split the home-services folders of `packages/core` into their own package ([DECISIONS.md](DECISIONS.md)).

## Retention

| Data                                         | Kept                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------- |
| Provider event ids (calls, texts)            | 90 days (`data.retention`, daily)                                           |
| Events handed on to webhooks, and deliveries | 30 days after they were handed on                                           |
| Stripe notification ids                      | 400 days                                                                    |
| Photos and videos                            | As long as each business chooses (30 days or more), or until removed        |
| Sessions, sign-in links and challenges       | Until they expire (`identity.purge-expired`, hourly)                        |
| Everything else                              | Until the business removes it, or the customer's data is removed on request |
| Activity log                                 | Indefinitely; the application cannot change or delete it                    |
