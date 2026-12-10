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

## Phase 2: identity, tenants, users and permissions (2026-12-10)

- **Outcome:** a person can register a business, sign in, invite a team with roles, and manage it. Every request
  resolves who is asking and what they may do from the database; nothing about identity is trusted from the client.
- **Features:** ON-01, AD-02, AD-03, AD-04 and AD-09 done. AD-01, AD-07 and AD-08 partial (see traceability notes).
- **Decisions:** implemented ADR-0004 and ADR-0005 as written. Additions made while building:
  - Routes declare their access (`public`, `user`, `tenant` plus a permission, `platform`). The server refuses to
    start if an `/api` route declares none, and a tenant route must carry `:tenantId` in its path.
  - A business the caller does not belong to answers 404, identical to one that does not exist.
  - Permission is checked before the body is validated, so a refused caller learns nothing about a route.
  - The platform role is granted from the command line only (`npm run platform:admin`). There is no HTTP route for it.
  - A platform administrator gets no access to the routes of a business; they act through the platform console.
  - Nobody can change or remove their own membership, and only an owner can create, change or remove an owner. This
    is what stops a business losing its last owner.
  - Sign-in is paused for an address after 8 wrong passwords in 15 minutes (per process; see limitations).
- **Files:** `packages/shared/src/{permissions,identity}.ts`; `packages/db/src/schema/identity.ts`,
  `packages/db/drizzle/0000_identity.sql`, `packages/db/src/{tenancy,rls}.ts`; `packages/core/src/identity/*`;
  `apps/api/src/plugins/{access,throttle}.ts`, `apps/api/src/routes/{auth,tenant,platform}.ts`;
  `apps/worker/src/handlers.ts`; `apps/web/src/{lib,layouts,pages}`; `packages/ui` form, table and confirm
  components; `scripts/platform-admin.ts`.
- **Database:** migration `0000_identity` adds `users`, `sessions`, `auth_tokens`, `tenants`, `memberships`,
  `invitations` and `audit_events`. Row-level security is forced on the tenant tables. `audit_events` is
  append-only: update, delete and truncate are revoked from the application role. New queue
  `identity.purge-expired`, scheduled hourly. Applied to `quotering` and `quotering_test`.
- **API:** `/api/v1/auth/*` (register, login, logout, me, password forgot, reset and change, email verify and
  resend, sessions, invitation preview and accept), `/api/v1/t/:tenantId` (business, members, invitations, audit
  events), `/api/v1/platform/*` (tenants, users).
- **Checks:** `npm run check` passed: Prettier clean, ESLint 0 problems, TypeScript 0 errors, 232 tests in 20 files
  passed (140 API, 22 database, 36 web, plus core, shared, UI and worker), API, worker and web builds succeeded. Also
  ran a 14-step live test against the production build of the API on the development database: register, confirm
  email from the development outbox, invite, accept, role checks, cross-business 404, audit log, sign-out. The
  server log from that run contained no passwords, tokens or email addresses. The test accounts were removed
  afterwards with `scripts/smoke-cleanup.ts`.
- **Security checks (all automated):** Argon2id hashes only; the session token is stored as a SHA-256 hash and sent in
  an HttpOnly, SameSite=Lax cookie; idle (7 days) and absolute (30 days) expiry; sign-out, password change, password
  reset and account disable revoke sessions on the server; a wrong password and an unknown email are
  indistinguishable; password reset does not reveal whether an account exists; reset, confirmation and invitation
  links are single-use, expire, and cannot be used for one another; state-changing requests need the CSRF header and
  an allowed origin; a second registration for an existing email cannot take over the account; an invitation for an
  existing account cannot set its password; concurrent acceptance creates one membership; for every tenant route a
  member of business A gets 404 on business B, including by naming a member or invitation of B under the path of A;
  every role is tested against every tenant route; a tenant id in a body or header is ignored; search input is
  treated as text; the audit log cannot be altered by the application.
- **Known limitations:**
  - No second sign-in factor yet. Planned with the security hardening in Phase 12.
  - The failed-sign-in pause and the rate limiter keep their counters in memory per API process. With several API
    instances the effective limits multiply. A shared store is a Phase 12 item.
  - Email is sent over SMTP. Without `SMTP_URL` (development only) messages are written to `storage/dev-mail`.
    Delivery to a real mailbox has not been tested, because no SMTP credentials were provided.
  - An owner cannot leave a business or hand it over in one action; another owner has to change their role.
  - Pages behind sign-in now load on demand, but the main web bundle is still 647 kB (192 kB compressed) because it
    is mostly libraries. Splitting vendor code is a Phase 12 performance item.
  - The web screens use the interim design tokens. No approved design files were provided.
- **Git:** branch `feature/phase-02-identity`, commit `feat(auth): add tenant-aware authentication and roles`.
- **Next:** Phase 3, business onboarding and configuration.
