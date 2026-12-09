# ADR-0001: Build QuoteRing as a standalone monorepo, not on the Aaga runtime

Status: accepted (2026-12-09)

## Context

The working folder held two existing codebases: the Aaga no-code platform backend and frontend. Aaga builds apps at
runtime from "modules" stored in dynamically created tables. The request was to understand that code and then create
the new app.

## Decision

QuoteRing is a new TypeScript monorepo in this folder. Aaga is read-only reference material and is ignored by git.

## Reasons

- QuoteRing needs foreign keys, unique constraints, working transactions and row-level security for tenant isolation,
  idempotent webhooks, versioned pricing and consent records. Aaga's dynamic tables and custom ORM do not provide these
  (its transactions are documented as no-ops).
- Aaga's open security findings (MD5 passwords, tenant id trusted from headers, default-allow permission gates,
  unauthenticated AES-ECB) would have to be fixed first, across a platform that other apps depend on.
- Aaga has no telephony, SMS, pricing, quoting or scheduling code to reuse.

## Consequences

- Good ideas are carried over as designs, not as code (listed in `docs/PHASE_0_REPORT.md`).
- QuoteRing has its own database. It never reads or writes Aaga's.
- If the business later wants QuoteRing data inside Aaga, that is an integration through QuoteRing's public API
  (Phase 10), not a shared database.

## Rejected

- **Build QuoteRing as an Aaga app.** Fastest to demo, but it inherits every defect above and cannot meet the isolation
  and idempotency requirements.
- **Fork Aaga and harden it.** Larger than the product itself, and leaves two diverging platforms.
