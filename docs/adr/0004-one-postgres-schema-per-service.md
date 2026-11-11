# ADR-004: One Postgres instance, with one schema per service

- **Status:** Accepted
- **Date:** 2026-11-10
- **Detail:** [architecture.md § 8.1](../architecture.md#81-persistence-one-postgres-a-schema-per-service)

## Context

Each microservice should own its data. The task allows Postgres, MSSQL, MySQL or MongoDB. The design
relies on transactions (for the outbox), unique constraints (for idempotency and "one open scan per
endpoint"), and sorting and paging in the database by a computed expression
([ADR-005](0005-endpoint-state-computed-at-read-time.md)).

## Decision

We will run one Postgres server with one schema per service: `state` (state-manager), `intel`
(hash-analyzer) and `commander` (tcp-commander). A service reads and writes only its own schema,
through its own migrations. It never joins or queries another service's schema.

## Alternatives considered

- **A separate database server per service.** This gives stronger isolation, but more to run,
  with no functional gain at this stage. The schema layout makes this move a change of connection
  string later.
- **MongoDB.** The task allows it, but the design depends on multi-row transactions, unique
  constraints and server-side sorting by a computed expression, which Postgres provides directly.

## Consequences

- Ownership is clear, and there is only one server to run and back up.
- The server is a shared point of failure and a shared performance budget: a heavy query in one
  service slows the others.
- The boundary is kept by discipline, not by credentials. Per-service database users would enforce
  it.
