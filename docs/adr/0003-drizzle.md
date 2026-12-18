# ADR-0003: Drizzle ORM with reviewed SQL migrations

Status: accepted (2026-12-09)

## Decision

Use Drizzle ORM for queries and Drizzle Kit to generate SQL migration files, which are reviewed, committed and applied
by a migration command. One ORM only.

## Reasons

- Row-level security needs `SET LOCAL` inside a transaction and policies written in SQL. Drizzle is a thin layer over
  SQL, so both are natural. Prisma's engine and connection handling make per-transaction settings harder to guarantee.
- Migrations are plain SQL files. Policies, composite foreign keys, partial indexes and grants live in the same history
  as tables.
- No code generation step and no separate engine binary. Types come from the schema source.

## Rules

- Schema changes go through a migration file. No auto-sync against any database (the reference platform's `synchronize` is the
  counter-example).
- A migration that drops or rewrites data is written as expand, migrate, contract across releases and is flagged in the
  phase log.
- Migrations run as a privileged role. The application role cannot change schema.
- CI applies all migrations to an empty database and checks that the schema source and the migrations agree.
