# Phase log

One entry per phase, newest last. Commands listed under "Checks" were actually run; results are as observed.

## Phase 0: discovery and architecture (2026-12-09)

- **Outcome:** repository initialised; existing the earlier platform code surveyed; architecture, decisions and roadmap written. No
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
