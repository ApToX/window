# ADR-006: TCP connections are tracked as leases

- **Status:** Accepted
- **Date:** 2026-11-10
- **Detail:** [architecture.md § 5.4](../architecture.md#54-connections-and-presence)

## Context

The task's clarifications say that an endpoint holding a TCP connection is active, even when it
sends nothing. The sockets live in tcp-commander, but state-manager decides the state
([ADR-002](0002-state-manager-single-writer.md)). If tcp-commander crashes or loses the broker, it
never announces the disconnect.

## Decision

We will publish each connection as a lease. `endpoint.connected` carries a `connectionId` and an
end time 90 s ahead. tcp-commander renews the leases of its open connections every 30 s with
`connections.present`. state-manager treats an endpoint as connected only while `connected_until`
is in the future. Every event names its `connectionId`, so a late or repeated event cannot revive
an old connection.

## Alternatives considered

- **Mark connected on connect, clear on disconnect.** This is simpler and produces no ongoing
  traffic. But a crash leaves endpoints shown as active forever.
- **state-manager asks tcp-commander who is connected when it reads.** This is always exact, but
  it puts a synchronous dependency in the read path and needs every tcp-commander instance to
  answer.

## Consequences

- The state corrects itself within 90 s of a tcp-commander crash.
- Presence produces steady traffic: one batch per instance every 30 s.
- After a crash, the affected endpoints can still show as connected for up to 90 s.
- `PRESENCE_INTERVAL_MS` must stay well below `PRESENCE_LEASE_MS`.
