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
- After an outage failure the consumer holds its next deliveries, unacknowledged, for 5 s, then
  runs them; another outage failure among them pauses it again, and any success ends the pause.
  So each 5 s of an outage costs at most `prefetch` (20) deliveries through `Q.retry` and their
  warnings, and the backlog waits in `Q` untouched. Messages flow again at most about 5 s after
  the database is back.
- The pause is per work queue: every handler of state-manager and tcp-commander needs Postgres,
  so one outage failure says the next delivery will fail too. Broadcast consumers never pause.
  Held deliveries are let go unsettled when their channel closes or the bus shuts down; the
  broker requeues them.
- A message that always fails with a connection error (for example one that crashes the
  connection) would cycle forever instead of being parked. Nothing in Window does that today;
  watch for a retry-queue depth that never falls.
- hash-analyzer's consumer does not touch Postgres, and a RabbitMQ outage stops consumption
  altogether, so neither needs the predicate.

## Alternatives considered

- **A bigger retry budget or exponential backoff:** still finite, so a longer outage parks the
  same messages; and it slows down the parking of really bad messages.
- **Cancelling the consumer while the database is down, or a shared health signal:** stops the
  churn too, but cancelling and re-subscribing has to survive reconnects and shutdown, and a
  health probe is a second definition of "down". The pause above uses the handler's own failure
  as the signal and keeps the subscription.
- **Parking-queue replay tooling:** still wanted for real poison messages, but it makes an operator
  repair what was never broken.
