# ADR-0001: Build QuoteRing as a standalone monorepo, not on the earlier platform's runtime

Status: accepted (2026-12-09)

## Context

The working folder held two existing codebases: the earlier no-code platform backend and frontend. the earlier platform builds apps at
runtime from "modules" stored in dynamically created tables. The request was to understand that code and then create
the new app.

## Decision

QuoteRing is a new TypeScript monorepo in this folder. the earlier platform is read-only reference material and is ignored by git.

## Reasons

- QuoteRing needs foreign keys, unique constraints, working transactions and row-level security for tenant isolation,
  idempotent webhooks, versioned pricing and consent records. the earlier platform's dynamic tables and custom ORM do not provide these
  (its transactions are documented as no-ops).
- the earlier platform's open security findings (MD5 passwords, tenant id trusted from headers, default-allow permission gates,
  unauthenticated AES-ECB) would have to be fixed first, across a platform that other apps depend on.
- the earlier platform has no telephony, SMS, pricing, quoting or scheduling code to reuse.

## Consequences

- Good ideas are carried over as designs, not as code (listed in `docs/PHASE_0_REPORT.md`).
- QuoteRing has its own database. It never reads or writes the earlier platform's.
- If the business later wants QuoteRing data inside the earlier platform, that is an integration through QuoteRing's public API
  (Phase 10), not a shared database.

## Rejected

- **Build QuoteRing as an the earlier platform app.** Fastest to demo, but it inherits every defect above and cannot meet the isolation
  and idempotency requirements.
- **Fork the earlier platform and harden it.** Larger than the product itself, and leaves two diverging platforms.
