# Security review

A review of QuoteRing as built through Phase 12 (2026-12-18), done by reading the code and running the automated
tests, the dependency audit and a local load test. It is not a penetration test and no outside party has reviewed it.
Every control below has an automated test unless marked otherwise.

## What protects what

| Area               | Control                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant isolation   | PostgreSQL row-level security, forced, on all 49 tenant-owned tables; the application role is not a superuser and cannot bypass it; the migration fails if a table lacks it. Every tenant route answers 404 to other businesses. Narrow read-only policies for a slug, a called number and an API key hash.                                                                                                            |
| Sessions           | Random tokens, stored as SHA-256; HttpOnly, SameSite=Lax, `__Host-` and Secure over https; 7-day idle and 30-day absolute expiry; revoked on sign-out, password change and reset, and account disable.                                                                                                                                                                                                                 |
| Passwords          | Argon2id; length rules and a list of common passwords (not checked against breach data); a wrong password and an unknown email look the same; sign-in paused after 8 failures in 15 minutes per address.                                                                                                                                                                                                               |
| Two-step sign-in   | TOTP (RFC 6238, checked against the RFC's vectors), secret encrypted with AES-256-GCM, each code works once, 10 one-time recovery codes stored as hashes, a five-minute five-try challenge between password and code. Optional per person.. A platform administrator can turn it off for someone who lost their codes (sessions ended, person emailed, recorded); for another administrator only from the command line |
| CSRF               | State-changing requests need a custom header and an allowed origin; API-key routes read no cookie.                                                                                                                                                                                                                                                                                                                     |
| Access control     | Every `/api` route declares who may call it or the server will not start; five roles with a fixed permission list; plan features checked after the permission.                                                                                                                                                                                                                                                         |
| Input              | Every body, query and header validated with Zod; uploads checked by their bytes; size limits per route; HTML is never rendered from customer text.                                                                                                                                                                                                                                                                     |
| Outbound requests  | Webhooks only to https named hosts, resolved before each send, never to private, loopback or link-local addresses; no redirects followed; 10-second timeout.                                                                                                                                                                                                                                                           |
| Provider callbacks | Twilio and Stripe signatures verified before anything is read (Stripe with each business's own secret and a five-minute window); every provider event handled once.                                                                                                                                                                                                                                                    |
| Secrets at rest    | Calendar and Jobber tokens, webhook secrets, Stripe keys and TOTP secrets encrypted with AES-256-GCM under `CREDENTIALS_ENCRYPTION_KEY`; API keys and all link tokens stored as SHA-256 hashes; none returned after saving.                                                                                                                                                                                            |
| Logging            | Pino with redaction of phones, emails, tokens, bodies and query strings; the audit log is append-only for the application role.                                                                                                                                                                                                                                                                                        |
| Headers            | Helmet: API content security policy `default-src 'none'`, `frame-ancestors 'none'`, nosniff, same-site resource policy; files served with a sandbox policy.                                                                                                                                                                                                                                                            |
| Rate limits        | Global per address, stricter for sign-in, public forms, public quote and feedback pages, and per API key.                                                                                                                                                                                                                                                                                                              |
| AI                 | The model's output is schema-checked; it cannot send prices, links or promises; danger words stop it before any call; tool calls are scoped to the conversation's business.                                                                                                                                                                                                                                            |
| Privacy            | A customer's personal data can be removed on request, files included; retention jobs remove provider records past their keeping period.                                                                                                                                                                                                                                                                                |

## Dependency audit

`npm audit` on 2026-12-18: **0 critical, 0 high, 4 moderate**. All four are the same advisory
([GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99): the esbuild development server can be
read by any website) in the copy of esbuild that `drizzle-kit` bundles through `@esbuild-kit/*`. `drizzle-kit` is a
development tool for generating migrations; it never runs in production and never starts that server. CI runs
`npm audit --omit=dev --audit-level=high`, which passes.

**Recorded exception:** accepted until `drizzle-kit` drops `@esbuild-kit`; review at each dependency update.

## Load test

Run locally on 2026-12-18 against the production build of the API on the test database (one process, Windows laptop,
PostgreSQL 17 on the same machine), 20 requests in flight:

| Request                               | Requests/s | p50   | p95    | p99    | Errors |
| ------------------------------------- | ---------- | ----- | ------ | ------ | ------ |
| `GET /healthz`                        | 3,069      | 5 ms  | 14 ms  | 20 ms  | 0      |
| `GET /api/v1/t/:id/leads` (signed in) | 315        | 57 ms | 103 ms | 141 ms | 0      |

The signed-in request resolves the session, the membership and the permission, opens a scoped transaction and reads
the list each time. No performance targets were set in the brief, so these are a baseline, not a pass or fail. Repeat
with `scripts/load-test.ts` on the production-like environment before launch.

## Accessibility

35 page states in the web tests are checked with axe-core (colour contrast excluded, as it needs real layout): no
violations. Pages without such a check have not been checked automatically. Forms have labels, errors are announced, pages have one main landmark and a skip link, and everything is
reachable by keyboard. Not done: a manual check with a screen reader and a colour contrast check against final design
tokens, which do not exist yet (the screens use interim tokens).

## Findings and their status

| Finding                                                                                                  | Status                                                                                                                      |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Rate limits and the sign-in pause count per API process; several processes multiply them.                | Open. Needs a shared store (Redis or the database). Owner: engineering.                                                     |
| The webhook host check happens before the connection; a DNS change in between is not caught.             | Open, low. Mitigation: a proxy that refuses private addresses. Owner: engineering.                                          |
| `CREDENTIALS_ENCRYPTION_KEY` has no rotation tool.                                                       | Open. Owner: engineering.                                                                                                   |
| A business's transaction could write its own plan.                                                       | Fixed in this phase: a database trigger refuses it outside the platform scope (tested).                                     |
| Wrong second-step codes were counted per challenge only; a person with the password could keep guessing. | Fixed (audit, 2026-12-18): counted per person across challenges; ten in a row lock the second step for 15 minutes (tested). |
| Turning a disabled member back on did not count against the plan's seats.                                | Fixed (audit): checked under the same lock as invitations (tested).                                                         |
| Webhooks and Jobber copies continued after a downgrade or suspension.                                    | Fixed (audit): checked when events are handed on and before each send (tested).                                             |
| The webhook address check missed IPv6 forms carrying an IPv4 address (NAT64, 6to4, compatible).          | Fixed (audit): addresses are expanded and the IPv4 address inside is checked (tested).                                      |
| A business's own transaction could change its suspension status.                                         | Fixed (audit): the plan guard trigger now covers status and its reason.                                                     |
| Starting a website chat again with the same request key moves the chat to a new token.                   | Open, low: the key is random and held in the visitor's browser. Owner: engineering.                                         |
| Two-step sign-in is optional, also for platform administrators.                                          | Open. Recommend requiring it for platform administrators. Owner: product.                                                   |
| Removed customer data remains in backups until they age out.                                             | Accepted; documented in OPERATIONS.md. Owner: product, for the privacy notice.                                              |
| No outside penetration test.                                                                             | Open. Recommended before launch. Owner: product.                                                                            |
