# QuoteRing

Missed-revenue recovery, lead qualification and customer intake for home-service businesses. QuoteRing turns missed
calls and other inbound enquiries into qualified, schedulable jobs, and shows the business what happened to each lead.

One repository, three processes, one database: a React web app, an HTTP API and a background worker, on PostgreSQL.

## Getting started

Requirements: Node.js 22.12 or newer (`.nvmrc`) and PostgreSQL 17. No Docker or Redis is needed.

```bash
npm install
cp .env.example .env      # then set the two database passwords
npm run db:setup          # creates the quotering_app role and the quotering / quotering_test databases
npm run db:migrate        # applies migrations, installs the job queue, checks row-level security
npm run db:migrate -- --test
npm run dev               # API on :4000, worker, web app on http://localhost:5173
```

`DATABASE_ADMIN_URL` is a privileged role and is used only by the `db:` commands. The running application connects as
`quotering_app`, which is not a superuser, so row-level security applies to it.

To see the product without an account, open `http://localhost:5173/demo`: a sandbox that replays one missed call with
sample data and calls no API.

With the defaults nothing leaves your machine: text messages and the assistant are mocks (`CHANNEL_PROVIDER=mock`,
`AI_PROVIDER=mock`) and email is written to `storage/dev-mail`. Every setting is explained in `.env.example`.

## Commands

| Command                                                | What it does                                                             |
| ------------------------------------------------------ | ------------------------------------------------------------------------ |
| `npm run dev`                                          | Starts the API, the worker and the web app with reload                   |
| `npm run check`                                        | Format check, lint, typecheck, tests and build. Run before every commit. |
| `npm test`                                             | All tests. Integration tests use the `quotering_test` database.          |
| `npm run test:smoke`                                   | Read-only checks against a running API (`-- <url>` for another address)  |
| `npm run lint` / `npm run typecheck` / `npm run build` | Individual checks                                                        |
| `npm run format`                                       | Formats the repository with Prettier                                     |
| `npm run db:generate`                                  | Generates a migration from changes to `packages/db/src/schema`           |
| `npm run db:migrate`                                   | Applies migrations (`-- --test` for the test database)                   |
| `npm run db:backup` / `npm run db:restore-check`       | Takes a backup; restores one into a scratch database and checks it       |
| `npm run platform:admin -- grant <email>`              | Gives an existing account the platform role (`revoke` removes it)        |

## Layout

| Path              | Contents                                                                |
| ----------------- | ----------------------------------------------------------------------- |
| `apps/web`        | Frontend: the React web app                                             |
| `apps/api`        | Backend: HTTP API and webhook endpoints (Fastify)                       |
| `apps/worker`     | Backend: background job handlers and schedules                          |
| `packages/core`   | Backend: every business domain, vendor adapters, configuration, logging |
| `packages/db`     | Backend: database schema, migrations and tenant-scoped access           |
| `packages/shared` | Schemas, contracts and pure calculations shared by server and browser   |
| `packages/ui`     | Design tokens and accessible components                                 |
| `scripts`         | Database, backup, smoke-test and load-test commands                     |

Import rules between these are enforced by ESLint and described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Deploying

Build with `npm ci && npm run build`, then run `node apps/api/dist/main.js` and `node apps/worker/dist/main.js` with
`NODE_ENV=production`, and serve `apps/web/dist` as static files. Migrate first with `npm run db:migrate`. Liveness is
`/healthz`, readiness is `/readyz`, and `npm run test:smoke -- https://your-api` checks a deployment without changing
anything. The full procedure, rollback, backups and the runbook are in [docs/OPERATIONS.md](docs/OPERATIONS.md).

## Documentation

| Document                                                             | Contents                                                          |
| -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)                         | Structure, domain model, tenant isolation, API, logging, security |
| [docs/DECISIONS.md](docs/DECISIONS.md)                               | Why it works this way: idempotency, rate limits, workarounds      |
| [docs/adr/](docs/adr/)                                               | The eight founding decision records                               |
| [docs/OPERATIONS.md](docs/OPERATIONS.md)                             | Deploying, rolling back, backups, monitoring, upkeep, runbook     |
| [docs/BACKLOG.md](docs/BACKLOG.md)                                   | What is paused or not built, and how to pick it up                |
| [docs/LAUNCH_CHECKLIST.md](docs/LAUNCH_CHECKLIST.md)                 | What is open before the first real customer, with owners          |
| [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)                         | Jobber, Stripe, webhooks and the public API                       |
| [docs/COMPLIANCE_NOTES.md](docs/COMPLIANCE_NOTES.md)                 | What is enforced before a message is sent, and payments           |
| [docs/METRICS.md](docs/METRICS.md)                                   | The definition of every figure in reports                         |
| [docs/audit/](docs/audit/20-POINT-PRODUCTION-AUDIT.md)               | The 20-point production audit: what was fixed and what is open    |
| [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md)                   | Security controls, dependency audit, load test, open findings     |
| [docs/TELEPHONY_TEST_CHECKLIST.md](docs/TELEPHONY_TEST_CHECKLIST.md) | The checks to run with a real Twilio account and real phones      |
| [docs/FEATURE_TRACEABILITY.md](docs/FEATURE_TRACEABILITY.md)         | Every feature id, its status and its test                         |
| [docs/PROJECT_PRD.md](docs/PROJECT_PRD.md)                           | The product in plain words: what it does and how it was built     |
| [docs/history/](docs/history/)                                       | The build record: phase log, roadmap, first report, audit         |

## Conventions

- Tenant-owned tables are queried only through `withTenant` and must have a row-level security policy. The migration
  command refuses to finish if one is missing.
- The running applications read environment variables only through `packages/core/src/config.ts`. Scripts and test
  helpers read the database addresses they need directly.
- Log through the shared logger, with an `event` named `area.action`. It redacts phone numbers, emails, tokens and
  message bodies.
- A vendor's wire format lives in its one adapter file, behind an interface.
- A test for a known defect asserts the correct behaviour and is marked `it.fails('[ID] ...')`.

## Reference folders

Two `nocode-*` folders may sit next to the code on the original development machine. They hold an earlier, unrelated
platform, are ignored by git, and must never be added to this repository: their own documentation says they contain
committed credentials. Nothing here reads them; keep them outside the working folder if you can.
