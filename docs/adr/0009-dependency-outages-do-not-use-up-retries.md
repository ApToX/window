# ADR-009: A dependency outage delays messages; it does not use up their retries

- **Status:** Accepted
- **Date:** 2026-11-13
- **Amends:** [ADR-003](0003-at-least-once-delivery-with-outbox.md) (retry, then park)

## Context

ADR-003 retries a failing message 10 times, 5 s apart, then parks it for an operator. The budget
assumes the message is the problem. A chaos run (`npm run chaos`) showed what it does when the
database is: with Postgres refusing connections for 65 s, state-manager parked 130 valid messages,
115 of them scan reports the API had already answered `202`. Nothing replays the parking queue, so
those reports were effectively lost.

## Decision

`MessageBus` takes an `isDependencyOutage(error)` predicate. A failure it recognises is retried through
`Q.retry` like any other, but the attempt count is not increased, so it is never parked.
state-manager and tcp-commander pass `isDbUnavailable` from `@window/database`: connection
exceptions (SQLSTATE class 08), shutdown and start-up (57P01–57P03), too many connections (53300),
a database closed to connections (55000 with that message), network errors, and node-postgres'
dropped-connection errors. Bad data (classes 22 and 23) is still parked at once.

## Consequences

- A Postgres outage of any length parks nothing; messages flow again seconds after it ends.
- During an outage every in-flight message cycles through `Q.retry` every 5 s and logs a warning.
  The queues grow with incoming traffic, which is the intended backlog.
- A message that always fails with a connection error (for example one that crashes the
  connection) would cycle forever instead of being parked. Nothing in Window does that today;
  watch for a retry-queue depth that never falls.
- hash-analyzer's consumer does not touch Postgres, and a RabbitMQ outage stops consumption
  altogether, so neither needs the predicate.

## Alternatives considered

- **A bigger retry budget or exponential backoff:** still finite, so a longer outage parks the
  same messages; and it slows down the parking of really bad messages.
- **Pausing consumption while the database is down:** avoids the retry churn, but needs a health
  signal shared by every handler and resumes no faster.
- **Parking-queue replay tooling:** still wanted for real poison messages, but it makes an operator
  repair what was never broken.
