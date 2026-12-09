# ADR-0006: Background jobs on PostgreSQL (pg-boss), no Redis

Status: accepted (2026-12-09)

## Decision

Use pg-boss, a job queue stored in PostgreSQL, for all background work. Do not add Redis and BullMQ.

## Reasons

- **Transactional enqueue.** A webhook handler records the provider event and enqueues its job in one transaction.
  Either both exist or neither does. With Redis this needs an outbox table and a relay anyway.
- **One piece of infrastructure.** The development machine has PostgreSQL and no Redis or running Docker. Production
  has one less service to run, back up and monitor.
- pg-boss provides what the product needs: retries with backoff, delayed jobs, cron schedules, dead-letter queues,
  singleton keys for de-duplication, and `SKIP LOCKED` claiming so several workers can run.
- Expected volume (calls and messages for small businesses) is far below what a PostgreSQL queue handles.

## Rules

- Job payloads contain ids, not personal data. Handlers load what they need inside the tenant context.
- Every handler is idempotent. Outbound side effects carry a deterministic idempotency key.
- A job that exhausts its retries goes to a dead-letter queue and appears in the operations view with a replay action.
- Queue names and payload schemas are declared in one registry in `packages/core`.

## When to revisit

Sustained throughput above a few hundred jobs per second, or a need for sub-10 ms dispatch. The job registry hides the
library, so a move to Redis-based queues would be contained in one module.
