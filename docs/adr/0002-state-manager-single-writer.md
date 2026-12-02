# ADR-002: state-manager is the only writer of endpoints, scans and threats

- **Status:** Accepted
- **Date:** 2026-11-10
- **Detail:** [architecture.md § 3](../architecture.md#3-services)

## Context

Endpoint data comes from several places: REST reports reach api-gateway; TCP connections, scan
answers and terminate answers reach tcp-commander; verdicts come from hash-analyzer. The rules that
use this data (contact, next expected time, threats count, elimination status) depend on all of
these inputs together.

## Decision

We will have state-manager alone write the `state` schema. api-gateway and tcp-commander receive
data from endpoints but only publish events about it. hash-analyzer only publishes verdicts. Other
services refer to endpoint data by id, inside messages; api-gateway, which has no database at all,
proxies the UI's reads to state-manager's API.

## Alternatives considered

- **Each receiving service writes what it receives** (tcp-commander records connections,
  api-gateway records reports). This means one fewer hop per message. But several services would
  update the same endpoint row at the same time, and the state rules would be spread across them.

## Consequences

- The business rules and the handling of concurrent writes (upserts, guarded updates) live in one
  place, in SQL.
- The UI's read API serves the same data that was written, so no extra synchronisation is needed.
- state-manager and its database are the limit on write throughput.
- Other services cannot read endpoint data directly; they rely on what events carry.
- A newcomer may "fix" tcp-commander by having it record connections directly. That would break
  this rule; it publishes `endpoint.connected` instead.
