# ADR-008: An on-demand scan request is a synchronous call to tcp-commander

- **Status:** Accepted
- **Date:** 2026-11-10
- **Detail:** [architecture.md § 5.2](../architecture.md#52-on-demand-scan)

## Context

Everything else in Window works through events ([ADR-001](0001-choreography-over-rabbitmq.md)).
But when a user clicks "scan", they need to know right away what happened: whether the scan was
sent, queued until the endpoint connects, or already waiting.

## Decision

We will have api-gateway call tcp-commander over internal HTTP
(`POST /endpoints/:uuid/scan`). tcp-commander stores the command, or reuses the open one, before
it answers with `{commandId, alreadyPending}`. If tcp-commander is down, the user gets an error and
can retry.

## Alternatives considered

- **Publish a `scan.requested` event from the gateway.** This fits the style, but the gateway
  could only say "accepted", not what happened to the request.
- **Request and reply over RabbitMQ.** This gives the same answer as the HTTP call, with more
  machinery (reply queues, correlation ids, timeouts) and no gain in reliability, because the
  command is already stored before the answer.

## Consequences

- The UI shows the real outcome.
- The gateway depends on tcp-commander being up for this one action.
- This is a deliberate exception to the event-driven style. Do not "fix" it by turning it into an
  event without solving the feedback problem first.
