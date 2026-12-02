# ADR-005: Endpoint state is computed when it is read, never stored

- **Status:** Accepted
- **Date:** 2026-11-10
- **Detail:** [architecture.md § 7](../architecture.md#7-endpoint-state)

## Context

An endpoint becomes unstable or inactive because time passes, not because a message arrives. The
UI must sort and page endpoints by state. The inactivity period can be configured.

## Decision

We will compute the state in SQL each time endpoints are read. The inputs are the current time,
the connection lease (`connected_until`), `next_expected_at`, `last_seen_at` and
`INACTIVE_AFTER_MS`. There is no `state` column.

## Alternatives considered

- **A stored state column, updated by a scheduler.** Sorting is faster at very large scale, and
  changes of state could produce events. But the scheduler can fall behind or stop, which leaves
  wrong states, and it is another job to run and monitor. It remains the upgrade path for large
  scale.

## Consequences

- The state is always correct when it is read. A change to the inactivity period applies to every
  endpoint immediately.
- Sorting by state evaluates the expression for every row and cannot use a plain index.
- No event is raised when an endpoint becomes inactive, and no history of state changes is kept.
  Alerting on either would need the scheduler above.
- A newcomer looking for "the status column" will not find one. That is deliberate.
