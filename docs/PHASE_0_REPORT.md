# Phase 0 report: repository discovery and architecture

Date: 2026-12-09. No feature code was written in this phase.

## 1. What was in the folder

| Item                            | Finding                                                                                                                                                           |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git                             | Not a repository. `git init -b main` was run in this phase. No remotes.                                                                                           |
| `nocode-backend/`  | the earlier no-code platform backend: Node 20, Express 4, TypeScript ESM, TypeORM plus a custom ORM over `pg`, MongoDB, optional Kafka, LangChain. About 450 test files. |
| `nocode-frontend/` | the earlier platform UI: React 18, Vite 6, Ant Design 5, Tailwind 3, Redux Toolkit, TanStack Query and Router. About 277 test files.                                     |
| Local tools                     | Node 22.20, npm 10.9, git 2.47, PostgreSQL 17.2 on `localhost:5432` (reachable). Docker is installed but not running. No Redis.                                   |
| Databases on the local server   | 13 databases, including an application database (69 tables, used by the earlier platform). No `quotering` database yet.                                                                         |

## 2. What the existing code is, and is not

the earlier platform is a platform on which apps are assembled at runtime. A business object is a "module": a row of metadata plus a
dynamically created table named by a numeric id. Nothing in it is a home-services product:

- **No telephony or SMS.** Twilio appears only as an enum value. Voice code exists only for ingesting finished AI-voice
  calls (Vapi, Retell, Exotel) into a "project intelligence" feature.
- **No quotes, pricebook, appointments or technician code.** A CRM "app" is a `contact` module with a few extra fields.
- **No Redis, no queue with retries.** Scheduling uses in-process timers on every replica.

Its own documentation lists open defects that matter for a product handling customer phone numbers and photos:

| Area       | Defect (their ID)                                                                                                                                |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Passwords  | Unsalted MD5; no rate limit on sign-in (BE-SEC-010)                                                                                              |
| Sessions   | JWT in `localStorage`, 7 days, no revocation; reset does not invalidate tokens (BE-SEC-007, FE-SEC-004)                                          |
| Tenancy    | Org id taken from path or header without a membership check (BE-SEC-002); several gates allow by default                                         |
| Data       | ORM transactions are no-ops (BE-ORM-001); `ORDER BY` and DDL defaults built from user input (BE-ORM-004/005)                                     |
| Secrets    | AES-256-ECB without integrity; webhook secrets stored in plaintext config (BE-INT-003); live credentials committed in Postman files (BE-SEC-001) |
| AI         | One shared vector collection with no tenant filter (BE-INT-005)                                                                                  |
| Operations | Schema auto-sync outside production (BE-PLT-001); CI deploys without running tests                                                               |

## 3. Decision: new monorepo, the earlier platform as reference only

QuoteRing is built as a new codebase in this folder ([ADR-0001](adr/0001-standalone-monorepo.md)). Reasons:

1. Tenant isolation, idempotent webhooks, deterministic versioned pricing and consent records need real constraints,
   foreign keys and transactions. Dynamic tables without working transactions cannot give those.
2. Fixing the defects above inside the earlier platform would be a larger and riskier job than building the product, and would change
   behaviour for every app already running on it.
3. The requested architecture (modular monolith, typed contracts, provider adapters) matches a fresh build.

The two the earlier platform folders are left untouched and are ignored by git. They contain committed credentials according to their
own docs, so they must never be added to this repository.

### Ideas taken from the earlier platform

| Idea                                                                                                   | Where it came from                        | Where it goes                              |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------- | ------------------------------------------ |
| Provider adapter with a normalized event, raw-body HMAC, timestamp window, constant-time compare       | `project-intelligence/voiceAi.service.ts` | `packages/channels`, Phase 5               |
| Idempotency by natural key `(tenant, provider, external id)` with a unique index                       | voice and message ingest                  | webhook event table, Phase 5               |
| Job claim with `FOR UPDATE SKIP LOCKED`, heartbeat, requeue of stale work, side effects never replayed | `ai-agents/runtime/runStore.ts`           | job queue, Phase 1                         |
| Tool risk tiers, unknown tools blocked, human approval for external actions                            | `ai-agents/tools/toolRisk.ts`             | AI tool registry, Phase 6                  |
| Capability-gated provider interface; ambiguity is an error, never a guess                              | `integrations/calendar`                   | calendar and CRM adapters, Phases 7 and 10 |
| Amounts in the smallest currency unit                                                                  | `integrations/payment`                    | pricing and payments, Phases 8 and 11      |
| Conversation, participant, message model with a read cursor                                            | `communication-system`                    | inbox, Phase 6                             |
| Secrets shown once, then masked; masked values never re-sent                                           | API keys and integrations UI              | integrations UI, Phase 10                  |
| `it.fails('[ID] ...')` for a known defect                                                              | both repos                                | test conventions, Phase 1                  |

## 4. Gaps and risks

| Risk                                          | Effect                                                                    | Handling                                                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| No approved Claude Design output was provided | UI is built from the design brief, not from approved screens              | A token-based design system is built in Phase 1 so screens can be restyled without rewrites. Listed as an open decision. |
| First country and trade are not chosen        | Messaging rules differ by country                                         | Country rules are configuration (`packages/core` compliance profiles). Nothing is enabled for production by default.     |
| No Twilio, AI, Google or Stripe credentials   | Live calls cannot be verified here                                        | Mock adapters plus contract tests. Real adapters are written against official SDKs and are off until configured.         |
| Docker not running, no Redis                  | Redis-based queues cannot run locally                                     | Postgres-backed queue ([ADR-0006](adr/0006-postgres-job-queue.md)).                                                      |
| corepack 0.34 cannot start pnpm 12            | pnpm is unavailable on this machine                                       | npm workspaces ([ADR-0002](adr/0002-stack.md)).                                                                          |
| Legal review                                  | Consent, quiet hours and A2P rules need a professional review per country | Recorded in `docs/COMPLIANCE_NOTES.md` from Phase 5. The software does not claim compliance.                             |
| Size of the build                             | 12 phases                                                                 | Each phase has its own branch, tests and commit.                                                                         |

## 5. Local database plan

The password in the earlier platform's `.env.example` belongs to the local `postgres` superuser. It is used only from a git-ignored
`.env` to create and migrate QuoteRing's own databases. Nothing is written to an application database or any other existing database.

| Object                    | Purpose                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Database `quotering`      | Development                                                                                                               |
| Database `quotering_test` | Integration tests (recreated by the test setup)                                                                           |
| Role `quotering_app`      | The application connects as this role. It is not a superuser and has no `BYPASSRLS`, so row-level security applies to it. |

## 6. Open decisions for the product owner

1. **Design**: is there an approved Claude Design project? If so, share the link and the tokens and screens will be aligned to it.
2. **First market and trade**: needed before any production messaging is switched on.
3. **Hosting**: target cloud for staging and production (affects the Phase 12 deployment guide only).
4. **First CRM integration**: Jobber is assumed in Phase 10 unless told otherwise.
5. **Branch policy**: phases are stacked on feature branches and `main` is not moved without approval (see [ADR-0008](adr/0008-git-and-phases.md)).

## 7. Where the rest of Phase 0 lives

- [ARCHITECTURE.md](ARCHITECTURE.md): structure, domain model, tenant isolation, API and webhook conventions, AI, security.
- [adr/](adr/): eight decision records.
- [IMPLEMENTATION_ROADMAP.md](IMPLEMENTATION_ROADMAP.md): phase scope, acceptance criteria, commit plan.
- [FEATURE_TRACEABILITY.md](FEATURE_TRACEABILITY.md): every feature ID mapped to a phase.
- [PHASE_LOG.md](PHASE_LOG.md): result of each phase.
