# ADR-0004: Tenant isolation with scoped access plus row-level security

Status: accepted (2026-12-09)

## Decision

One database and one schema for all tenants. Every tenant-owned row has `tenant_id`. Isolation is enforced three times:

1. **Server-resolved context.** The tenant is taken from the signed-in user's membership. Client-supplied tenant ids are
   selectors that are verified, never trusted.
2. **Scoped access in code.** `withTenant(tenantId, fn)` is the only way to query tenant-owned tables. It opens a
   transaction and runs `select set_config('app.tenant_id', $1, true)`, so the setting ends with the transaction and
   cannot leak to another request on a pooled connection.
3. **PostgreSQL row-level security.** Each tenant-owned table has `ENABLE` and `FORCE ROW LEVEL SECURITY` and one policy:
   `tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid`, used for both `USING` and `WITH CHECK`.
   With no tenant set, the comparison is null and no row is visible or writable.

The application connects as `quotering_app`, which is not a superuser, does not own the tables and has no `BYPASSRLS`.
Migrations run as a separate privileged role.

Cross-tenant references are prevented by composite foreign keys `(tenant_id, other_id)` to a unique `(tenant_id, id)`.

Platform-admin operations use `withPlatform(fn)`, which sets `app.platform = 'on'`. Policies allow it on the specific
tables the platform console needs. Every use is audited and requires the platform role on the session.

Lookups that must happen before a tenant is known (a session token, an inbound phone number, a public page slug) use
small dedicated tables or `SECURITY DEFINER` functions that return only the tenant id and the minimum needed.

## Reasons

- The reference platform's main tenancy defect was a missing check in one middleware. With row-level security, a forgotten filter returns
  an empty result.
- Schema-per-tenant or database-per-tenant makes migrations and pooling expensive at the number of small businesses
  this product targets. It can still be offered later to a large customer because access goes through one function.

## Consequences

- Every query on tenant data runs in a transaction. This is acceptable for this workload.
- Every new tenant-owned table needs the policy and a cross-tenant test. A helper generates the policy SQL and a test
  fails if a table with `tenant_id` has no forced policy.
- Reports across tenants are platform operations and go through the audited path.
