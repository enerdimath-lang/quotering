# Launch checklist

Each item is done, or open with an owner. "Engineering" and "Product" stand for whoever takes those roles; no names
were given in the brief. Status as of 2026-12-18.

## Built and tested

| Item                                                                 | Status | Evidence                                                              |
| -------------------------------------------------------------------- | ------ | --------------------------------------------------------------------- |
| `npm run check` passes (format, lint, types, all tests, builds)      | Done   | Phase 12 entry in PHASE_LOG.md                                        |
| Tenant isolation on every tenant-owned table                         | Done   | Database isolation tests; migration guard                             |
| A feature disabled by plan is unavailable in the API and the screens | Done   | `apps/api/test/hardening.test.ts`, `apps/web/test/hardening.test.tsx` |
| Removing a customer's data removes personal data and files           | Done   | `apps/api/test/hardening.test.ts`                                     |
| Backup restores into a fresh database and passes smoke checks        | Done   | Restore drill in OPERATIONS.md                                        |
| No high or critical dependency findings without a recorded exception | Done   | SECURITY_REVIEW.md                                                    |
| Deployment, rollback, migration guide and runbook                    | Done   | OPERATIONS.md                                                         |
| Metrics, job monitoring and alerting rules written                   | Done   | OPERATIONS.md; alerts still need wiring (below)                       |

## Before the first real customer

| Item                                                                                                                                                        | Owner       | Status |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ------ |
| Choose hosting; provision PostgreSQL 17 with point-in-time recovery, an S3 bucket with versioning, TLS                                                      | Engineering | Open   |
| Set production secrets in the host's secret store; generate the two 32-byte keys (`CREDENTIALS_ENCRYPTION_KEY`, `FILE_URL_SIGNING_KEY`) and `METRICS_TOKEN` | Engineering | Open   |
| Wire `/metrics` to a scraper and the alert rules in OPERATIONS.md to someone's phone                                                                        | Engineering | Open   |
| Schedule the nightly backup, its off-site copy, and the weekly restore check                                                                                | Engineering | Open   |
| Ship logs to a log store with 30-day retention                                                                                                              | Engineering | Open   |
| Repeat the load test on the production-like environment; agree targets                                                                                      | Engineering | Open   |
| Shared store for rate limits when running more than one API process                                                                                         | Engineering | Open   |
| Run `docs/TELEPHONY_TEST_CHECKLIST.md` with a real Twilio account and real phones                                                                           | Engineering | Open   |
| Verify Google Calendar, Jobber and Stripe with real test accounts (steps in INTEGRATIONS.md and the phase log)                                              | Engineering | Open   |
| Build an evaluation set of real conversations and measure the assistant before switching it on for anyone                                                   | Product     | Open   |
| Carrier registration for texting (A2P 10DLC in the US) for each business that sends texts                                                                   | Product     | Open   |
| Counsel review of message wording, consent basis and country profiles for the first market                                                                  | Product     | Open   |
| Privacy notice and terms that match what is collected, kept and sent, including backups                                                                     | Product     | Open   |
| Approved design tokens and a manual accessibility check with a screen reader                                                                                | Product     | Open   |
| Outside penetration test                                                                                                                                    | Product     | Open   |
| Require two-step sign-in for platform administrators                                                                                                        | Product     | Open   |
| How businesses pay for QuoteRing (subscriptions are set by hand today)                                                                                      | Product     | Open   |
| Support contact and process for businesses                                                                                                                  | Product     | Open   |
