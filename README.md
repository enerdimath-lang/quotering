# QuoteRing

Missed-revenue recovery, lead qualification and customer intake for home-service businesses. QuoteRing turns missed
calls and other inbound enquiries into qualified, schedulable jobs, and shows the business what happened to each lead.

It is the first product on a reusable core platform: identity, tenancy, messaging, AI orchestration, jobs and
integrations are shared; home-services logic lives in its own package.

## Status

Built in phases. See [docs/PHASE_LOG.md](docs/PHASE_LOG.md) for what is finished and
[docs/IMPLEMENTATION_ROADMAP.md](docs/IMPLEMENTATION_ROADMAP.md) for what each phase delivers.

## Documentation

| Document                                                         | Contents                                                                    |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------- |
| [docs/PHASE_0_REPORT.md](docs/PHASE_0_REPORT.md)                 | What was found in the starting folder and why QuoteRing is a new codebase   |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)                     | Structure, domain model, tenant isolation, API conventions, AI and security |
| [docs/adr/](docs/adr/)                                           | Architecture decision records                                               |
| [docs/IMPLEMENTATION_ROADMAP.md](docs/IMPLEMENTATION_ROADMAP.md) | Phase scope and acceptance criteria                                         |
| [docs/FEATURE_TRACEABILITY.md](docs/FEATURE_TRACEABILITY.md)     | Every feature ID, its phase, status and test                                |
| [docs/COMPLIANCE_NOTES.md](docs/COMPLIANCE_NOTES.md)             | What the product enforces before it sends a message, and payments           |
| [docs/METRICS.md](docs/METRICS.md)                               | The definition of every figure in reports                                   |
| [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md)                     | Jobber, Stripe, webhooks and the public API                                 |
| [docs/OPERATIONS.md](docs/OPERATIONS.md)                         | Deploying, rolling back, backups and restore, monitoring, runbook           |
| [docs/SECURITY_REVIEW.md](docs/SECURITY_REVIEW.md)               | Security controls, dependency audit, load test, open findings               |
| [docs/LAUNCH_CHECKLIST.md](docs/LAUNCH_CHECKLIST.md)             | What is done and what is open before launch, with owners                    |
| [docs/AUDIT_2026-12-18.md](docs/AUDIT_2026-12-18.md)             | The post-build audit: every finding and what was done with it               |

## Reference folders

The two `nocode-*` folders next to the code hold the earlier no-code platform. They are reference
material only, are ignored by git, and must not be added to this repository: their own documentation says they contain
committed credentials.

## Getting started

Requirements: Node.js 22.12 or newer and PostgreSQL 17 (the version CI and the documents assume). No Docker or Redis is needed.

```bash
npm install
cp .env.example .env      # then set the two database passwords
npm run db:setup          # creates the quotering_app role and the quotering / quotering_test databases
npm run db:migrate        # applies migrations, installs the job queue, checks row-level security
npm run db:migrate -- --test
npm run dev               # API on :4000, worker, web app on http://localhost:5173
```

`DATABASE_ADMIN_URL` is a privileged role and is used only by the two `db:` commands. The running application
connects as `quotering_app`, which is not a superuser, so row-level security applies to it.

## Commands

| Command                                                | What it does                                                             |
| ------------------------------------------------------ | ------------------------------------------------------------------------ |
| `npm run dev`                                          | Starts the API, the worker and the web app with reload                   |
| `npm run check`                                        | Format check, lint, typecheck, tests and build. Run before every commit. |
| `npm test`                                             | All tests. Integration tests use the `quotering_test` database.          |
| `npm run lint` / `npm run typecheck` / `npm run build` | Individual checks                                                        |
| `npm run format`                                       | Formats the repository with Prettier                                     |
| `npm run db:generate`                                  | Generates a migration from changes to `packages/db/src/schema`           |
| `npm run db:migrate`                                   | Applies migrations (`-- --test` for the test database)                   |
| `npm run platform:admin -- grant <email>`              | Gives an existing account the platform role (`revoke` removes it)        |

## Layout

| Path              | Contents                                             |
| ----------------- | ---------------------------------------------------- |
| `apps/api`        | HTTP API and webhook endpoints (Fastify)             |
| `apps/worker`     | Background job handlers                              |
| `apps/web`        | React web app                                        |
| `packages/shared` | Schemas and types shared by server and browser       |
| `packages/db`     | Database schema, migrations and tenant-scoped access |
| `packages/core`   | Configuration, logging, errors and the job queue     |
| `packages/ui`     | Design tokens and accessible components              |

Import rules between these are enforced by ESLint and described in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Conventions

- Tenant-owned tables are queried only through `withTenant` and must have a row-level security policy. The migration
  command refuses to finish if one is missing.
- The running applications read environment variables only through `packages/core/src/config.ts`. Scripts and test
  helpers read the database addresses they need directly.
- Log through the shared logger. It redacts phone numbers, emails, tokens and message bodies.
- A test for a known defect asserts the correct behaviour and is marked `it.fails('[ID] ...')`.
