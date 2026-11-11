# ADR-001: Services work together through events, not direct calls

- **Status:** Accepted
- **Date:** 2026-11-10
- **Detail:** [architecture.md § 2.2](../architecture.md#22-event-chain), [§ 6](../architecture.md#6-messaging-topology-and-delivery-guarantees)

## Context

The task requires microservices and RabbitMQ, and says that messages must not be lost, even when
something fails. A scan passes through four steps: reception, storage, analysis and elimination.
Each step belongs to a different service, and any of them can be down or slow at a given moment.

## Decision

We will have each service publish facts, such as `scan.received` or `threats.detected`, to one
RabbitMQ topic exchange (`window.events`). Every consuming service gets its own durable queue,
bound to the routing keys it handles, and no central component directs the flow. The bindings are
declared once, in `SUBSCRIPTIONS` in `libs/contracts`. The one exception is in
[ADR-008](0008-synchronous-on-demand-scan-request.md).

## Alternatives considered

- **Synchronous HTTP calls** (the gateway calls state-manager, which calls hash-analyzer, and so
  on). This is easier to follow. But a failure at any step fails the whole request, and every
  caller would need retries and storage of its own to meet "no message is lost", which amounts to
  building a queue badly.
- **A central orchestrator** that drives each scan through its steps. The flow would be visible in
  one place, but the orchestrator would become a bottleneck and a single point of failure, and it
  would need durable state for every scan. It is worth another look if flows become long and
  conditional.

## Consequences

- When a service is down, its work waits in its queue. Bursts are smoothed out, and each service
  scales by adding consumers.
- A new behaviour is added as a new subscriber. Existing services stay unchanged.
- No single place shows the whole flow, so it has to be documented (the event chain in
  `architecture.md`) and traced. Debugging needs correlation ids and good logging across services.
- The services are only eventually consistent: just after a report, the UI may not show its
  threats yet.
- Delivery is at least once, so every handler must tolerate duplicates
  ([ADR-003](0003-at-least-once-delivery-with-outbox.md)).
