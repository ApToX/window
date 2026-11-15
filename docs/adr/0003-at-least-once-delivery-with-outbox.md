# ADR-003: Delivery is at least once, with a transactional outbox and idempotent handlers

- **Status:** Accepted
- **Date:** 2026-11-10
- **Detail:** [architecture.md § 6.2](../architecture.md#62-failure-handling-the-same-pattern-for-each-queue)
- **Amended by:** [ADR-009](0009-dependency-outages-do-not-use-up-retries.md) (a database outage does not use up the 10 retries)

## Context

"Messages must not be lost, even in the event of error" applies at every hop: from endpoint to
gateway, gateway to broker, broker to consumer, and consumer to database to the next event.
Exactly-once delivery across a broker and a database is not available in practice. A service that
commits to its database and then publishes can crash between the two steps.

## Decision

We will deliver every message at least once and make every duplicate harmless:

- Exchanges are durable, queues are quorum queues, and messages are persistent.
- Publishers wait for the broker to confirm. REST answers `202` only after the confirm, and `503`
  if none arrives within 5 s. TCP sends `ack` only after the confirm.
- Consumers acknowledge a message only after their transaction commits.
- A failed message goes to `Q.retry` (5 s, up to 10 attempts) and then to `Q.parking`. It is never
  discarded.
- state-manager and tcp-commander write outgoing events to an outbox table in the same transaction
  as their data. A relay publishes them afterwards (`enqueue(tx, ...)` and `OutboxRelay`).
- Handlers are idempotent: `scanId` and `commandId` are primary keys (`ON CONFLICT DO NOTHING`),
  `analyzed_at IS NULL` guards analysis, and timestamps only move forward.
- `scanId` is required on every report, so a report the endpoint retries is counted once.

## Alternatives considered

- **Publishing after the commit**, without an outbox. This is simpler, but a crash between commit
  and publish loses the event without any error.
- **At-most-once delivery** (acknowledge on receipt). This is simpler, but it breaks the main
  requirement.

## Consequences

- No message is lost at any hop, including a crash between steps, and failures stay visible in
  the parking queues.
- Temporary failures, such as a database restart, are retried automatically.
- There is more machinery to maintain: retry and parking queues, the outbox and its relay, and
  idempotency guards.
- Every new handler must be idempotent and must not depend on message order. Reviewers need to
  check this on every change.
- Endpoints must also ignore a command id they have already handled, because a `terminate` can
  arrive twice.
- Parked messages need an operator. There is no alerting or replay tool yet.
