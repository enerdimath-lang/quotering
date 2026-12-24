# Decisions

Why QuoteRing works the way it does. Read this before changing anything that looks odd: most of the oddities below
are deliberate. The eight founding decisions are full records in [adr/](adr/); the rest were made while building and
are collected here from the phase log ([history/PHASE_LOG.md](history/PHASE_LOG.md)).

A new decision gets a numbered file in `adr/` when it changes the shape of the system, or a line here when it is a
rule inside one area.

## Founding decisions

| Record                                      | Decision                                                                |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| [ADR-0001](adr/0001-standalone-monorepo.md) | A new monorepo; the earlier no-code platform is reference only          |
| [ADR-0002](adr/0002-stack.md)               | TypeScript, Fastify, React, PostgreSQL, Zod contracts shared both sides |
| [ADR-0003](adr/0003-drizzle.md)             | Drizzle for schema and migrations                                       |
| [ADR-0004](adr/0004-tenant-isolation.md)    | Three layers of tenant isolation, ending in row-level security          |
| [ADR-0005](adr/0005-auth-and-sessions.md)   | Opaque session cookies, Argon2id, CSRF header plus origin check         |
| [ADR-0006](adr/0006-postgres-job-queue.md)  | Background jobs on PostgreSQL (pg-boss); no Redis                       |
| [ADR-0007](adr/0007-ai-safety.md)           | The model describes, code decides                                       |
| [ADR-0008](adr/0008-git-and-phases.md)      | Phased delivery, one branch per phase                                   |

## Structure

- **One `packages/core`, not a package per concern.** `ARCHITECTURE.md` first planned separate `messaging`,
  `channels`, `ai`, `integrations` and `home-services` packages. They were never split out: the domains share
  transactions, jobs and the lead services, and a package boundary would add wiring without isolating anything. The
  boundary that matters is kept inside core instead: each vendor sits behind an interface, in one adapter file, chosen
  by a factory (see "Vendor adapters" in `ARCHITECTURE.md`). Split a package out only when a second product needs
  core without home-services logic.
- **`apps/` and `packages/` stay, and are not renamed `frontend/` and `backend/`.** The names are the npm-workspace
  convention, the import rules in `eslint.config.js` are written against them, and the browser and both server
  processes share `packages/shared`. `apps/web` is the frontend; `apps/api`, `apps/worker` and `packages/{core,db}`
  are the backend.
- **Packages export TypeScript source, not built files.** The apps bundle them (tsup, Vite). There is no build order
  to maintain and no stale `dist` between packages.

## Tenancy and access

- Every `/api` route declares who may call it: `public`, `user`, `tenant` plus a permission, `platform`, or an API
  key. **The server refuses to start if a route declares nothing**, and a tenant route must carry `:tenantId`.
- A business the caller does not belong to answers 404, the same as one that does not exist.
- Permission is checked before the body is validated, and the plan feature after the permission, so a refused caller
  learns nothing about a route or a plan.
- The platform role is granted from the command line only (`npm run platform:admin`). No HTTP route grants it, and a
  platform administrator has no access to a business's own routes.
- Nobody changes or removes their own membership, and only an owner changes an owner. This is what stops a business
  losing its last owner.
- Three narrow row-level security policies let a transaction with no tenant read exactly one row: a business by its
  public slug, a phone-number row by the called number, an API key by its hash. They open no other table and allow no
  writing. Do not widen them.
- A database trigger, not only code, refuses a business changing its own plan, overrides or suspension status.
- The application role may add audit events, pricing rule versions, estimates and quote versions but cannot change or
  delete them. That is done with grants.

## Webhooks and idempotency

- **Verify, store once, enqueue, answer.** An incoming provider request is checked against its signature first; a
  failure answers 403 and stores nothing. The event is then stored under a unique `(provider, event id)`, and the job
  that follows is enqueued in the same transaction. A repeat changes nothing and gets the same answer.
- **Twilio** signs the full public URL plus the sorted form fields (HMAC-SHA1). `PUBLIC_API_URL` must therefore match
  what is entered in Twilio's console exactly, and a proxy that rewrites the host or scheme breaks every webhook.
- **Stripe** signs the exact bytes of the body, so that route keeps the raw body. Each business has its own webhook
  secret and address (`/webhooks/stripe/:tenantId`); the tolerance is five minutes. A payment is marked paid only
  when the notification names a checkout page QuoteRing made for that business and the amount and currency match.
  The page a customer returns to confirms nothing.
- The tenant of a webhook comes from the provider's own identifier (the called number, the address path checked by
  the signature), never from a value a sender can choose freely.
- **A text message is never sent twice.** If the provider's answer is lost, the message is marked "outcome unknown"
  for a person to follow up. Only a clear, temporary refusal is retried.
- **Public forms, bookings and website chats carry a request key.** The same key creates one lead or one visit, also
  when two requests arrive together. Requests are serialised per phone number and per email with advisory locks.
- The public form answers 202 with the same body whether the request was stored, repeated or discarded as automated.
- Events for other systems are written to `outbound_events` in the same transaction as the change, then claimed once
  by a job every minute. Nothing is announced that did not happen.
- Outgoing webhooks keep one delivery id across retries, are retried six times with growing pauses, never follow a
  redirect, and never contact a private, loopback or link-local address (checked on each send, IPv4-in-IPv6 included).
- Jobber has no idempotency key: the other system's id is stored as soon as it is known, and a record with one is
  never created again. Jobber also rotates refresh tokens, so refreshing happens under a per-business lock.
- Double booking is refused by a database exclusion constraint; the code turns that refusal into "that time was just
  taken".

## Messaging and rate limits

- Every outbound message passes **one send gate, twice**: when created and just before sending. A refusal is stored
  with its reason and the message is not sent later. The rules are in [COMPLIANCE_NOTES.md](COMPLIANCE_NOTES.md).
- A caller who rings again joins their open lead, and is texted at most once per 30 minutes and three times a day.
  The limit is per conversation (one business number and one customer number), not per customer.
- Campaigns reach at most 2,000 customers, none who had a campaign message in the last 30 days, never in quiet hours.
- An opt-out made by the customer can be undone only by the customer. "Yes" counts as opting back in only for
  someone who had opted out; otherwise it is an ordinary reply.
- A reminder or reply that falls in quiet hours is dropped, not sent later.
- **Rate limits and the sign-in pause count in memory, per API process.** With several API processes the effective
  limits multiply. A shared store is needed before scaling the API out (see [BACKLOG.md](BACKLOG.md)).
- `TRUST_PROXY_HOPS` must be stated in production. Too low and everyone shares one sign-in limit; too high and a
  client can invent its address.
- Metrics count requests by route pattern, never by path, so no id reaches them. `/metrics` exists only with
  `METRICS_TOKEN` set.

## Assistant

- The model returns one structured reading of the conversation. Which question comes next, whether the address is
  covered, when a lead is qualified and when a person takes over are fixed rules in `packages/core/src/ai/turn.ts`.
- Instructions are fixed text (`packages/core/src/ai/prompt.ts`). What a business configured and what a customer
  wrote travel as a separate JSON document, described to the model as data. There is no free "instructions" setting.
- Danger words are matched in code before any model is called.
- The model's own words reach a customer only as a short acknowledgement, and only if they contain no price, booking,
  promise or link. Everything else is fixed wording.
- Invalid output is retried once, then the conversation goes to a person.
- The Anthropic client has a 45-second timeout and one retry, and turns on the API's server-side fallback (a beta
  header). The model id is configuration (`AI_MODEL`); model ids are retired on a schedule, so expect to change it.
- The assistant re-checks the conversation after the model answers and discards its answer if a person took over.

## Money, time and data

- Money is whole cents plus a currency code, never a float. A quote keeps the currency it was made in.
- The price calculation and every report figure are pure functions in `packages/shared`; the written definitions in
  [METRICS.md](METRICS.md) must agree with them. Waiting, accepted, completed and paid amounts are never summed.
- Free times are computed on the business's own clock, so a 9:00 start stays 9:00 across a clock change.
- The built-in calendar is the source of truth; Google Calendar receives copies and is never read.
- Each business connects its own Stripe account with a restricted key. Money never passes through a platform account.
- A file's type is read from its first bytes and must match what it claims. Links to files are signed and short-lived.
- Removing a customer's data is one transaction: a storage failure undoes everything. Amounts stay for the
  business's accounts; an opt-out stays so it can be honoured.
- Live updates are polling, not a push channel.

## Operations

- Migrations only add. The previous version of the code must run on the new schema, so nothing is renamed in place
  and there are no down-migrations. `npm run db:migrate` refuses to finish if a tenant-owned table lacks row-level
  security.
- `/healthz` touches nothing external, so a dependency cannot restart the process; `/readyz` checks the database and
  the job queue and answers 503 to take the process out of rotation.
- The API starts even when the queue is unavailable and reports not ready. The worker does not.
- Account email is sent by the worker, so a stopped worker cannot email anyone about being stopped: a monitor must
  watch the metric.
- The two fatal `console.error` calls in `apps/*/src/main.ts` are deliberate. They report a configuration error
  before a logger can exist, and print variable names, never values.
- `CREDENTIALS_ENCRYPTION_KEY` cannot be changed without re-encrypting what it protects. Losing it means every
  business reconnects its integrations and re-enrols two-step sign-in.
- The runtime is pinned in `.nvmrc` and `engines`. Node.js releases reach end of life about every two and a half
  years; moving to the next long-term-support release is routine work, described in
  [OPERATIONS.md](OPERATIONS.md#keeping-it-alive).
