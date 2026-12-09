# ADR-0002: Technology stack

Status: accepted (2026-12-09). Versions are those current on the decision date.

| Concern         | Choice                                                                            | Why                                                                                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Language        | TypeScript 6.0, strict                                                            | One language end to end. TypeScript 7 is out, but `typescript-eslint` supports up to 6.0, and type-aware linting matters more than compile speed here. Revisit when the linter supports 7.       |
| Runtime         | Node.js 22 LTS                                                                    | Installed locally; required by Vitest 5 and pg-boss.                                                                                                                                             |
| Workspaces      | npm workspaces                                                                    | pnpm was preferred, but the corepack shipped with this Node cannot start pnpm 12. npm workspaces cover what this repo needs. Moving to pnpm later means replacing the lockfile; no code changes. |
| Task runner     | None (npm scripts)                                                                | Fewer than 15 packages. Turborepo adds caching that is not needed yet.                                                                                                                           |
| API             | Fastify 5 with `fastify-type-provider-zod`                                        | Schema-first routes, fast, good plugin model for auth, rate limits and raw-body webhooks.                                                                                                        |
| Validation      | Zod 4                                                                             | Same schemas on server and client.                                                                                                                                                               |
| Database        | PostgreSQL 17                                                                     | Row-level security, transactional job queue, JSONB for validated configuration.                                                                                                                  |
| Data access     | Drizzle ORM with SQL migrations                                                   | See [ADR-0003](0003-drizzle.md).                                                                                                                                                                 |
| Jobs            | pg-boss on PostgreSQL                                                             | See [ADR-0006](0006-postgres-job-queue.md).                                                                                                                                                      |
| Web             | React 19, Vite 8, React Router 7, TanStack Query 5                                | Mainstream, and the same family the earlier platform's team already knows.                                                                                                                                       |
| UI              | Own token-based components in `packages/ui`, Radix primitives for complex widgets | Accessible dialogs, menus and selects without adopting a whole visual framework. the earlier platform's Ant Design plus Tailwind mix is not carried over.                                                        |
| Passwords       | `@node-rs/argon2`                                                                 | Argon2id with prebuilt binaries for Windows and Linux.                                                                                                                                           |
| Logging         | Pino                                                                              | Structured logs with built-in redaction.                                                                                                                                                         |
| Tests           | Vitest 5, Testing Library, Playwright                                             | One runner for unit, integration and component tests.                                                                                                                                            |
| Lint and format | ESLint 10 (flat config) with `typescript-eslint`, Prettier 3                      | Type-aware rules and import-boundary rules.                                                                                                                                                      |
| Dates           | Luxon                                                                             | Explicit IANA time zones and daylight-saving handling.                                                                                                                                           |
| Phones          | `libphonenumber-js`                                                               | E.164 parsing per country.                                                                                                                                                                       |
| CI              | GitHub Actions                                                                    | Install, lint, typecheck, test with a PostgreSQL service, build, migration check.                                                                                                                |

## Version pins caused by the local Node version

React Router 8 and jsdom 30+ require Node 22.22 or newer; this machine has 22.20. React Router 7 and jsdom 29 are used
instead. Both can be raised when Node is updated; no code depends on the difference.

## Not adopted from the earlier platform

Express 4, TypeORM with `synchronize`, MongoDB, Kafka, Redux, Ant Design, LangChain. Each solved a problem QuoteRing
does not have, or solved it in a way listed among the earlier platform's own defects.
