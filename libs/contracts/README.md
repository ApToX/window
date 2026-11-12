# @window/contracts

Everything the services, the UI and the tests must agree on, defined once: domain and API types,
event payloads, exchange, queue and routing-key names, the map of which queue receives which event,
and the TCP frames. Producers and consumers are type-checked against the same definitions, so a
mismatched event is a compile error (decision D12).

Types, constants and the zod schemas shared by REST and TCP; zod is the only runtime dependency, and
`sideEffects: false` keeps it out of bundles that import only types and constants. Used by every
service, `@window/messaging`, `apps/web` and `e2e`.

## Build

```bash
npm run build -w @window/contracts
```

It is built automatically on `npm install` (root `postinstall`). Rebuild it with
`npm run build:libs` after editing, because consumers import the compiled `dist/`.

## Contents

| File | Exports |
| --- | --- |
| `src/endpoint.ts` | `EndpointState` (active, unstable, inactive), `CommunicationType` (REST, TCP), `EliminationStatus` (pending, eliminated, failed); API models `EndpointSummary`, `Threat`, `MaliciousHash`, `ScanCommandResult`, `Page<T>`; `ENDPOINT_SORT_FIELDS`, `EndpointSortField`, `SortDirection` |
| `src/scan.ts` | `ScanResult` (REST body), `EliminationResult`, and one payload per event: `ScanReceivedEvent`, `ScanPersistedEvent`, `ScanAnalyzedEvent`, `ThreatsDetectedEvent`, `EliminationReportedEvent`, `EndpointConnectedEvent`, `EndpointDisconnectedEvent`, `ConnectionsPresentEvent`, `HashesUpdatedEvent` |
| `src/messaging.ts` | `EXCHANGE`, `ROUTING_KEY`, `RoutingKey`, `EventMap` (routing key → payload), `QUEUE`, `SUBSCRIPTIONS` (queue → routing keys), `BROADCAST_KEYS` |
| `src/tcp.ts` | `EndpointFrame` (endpoint → Window), `WindowFrame` (Window → endpoint) |
| `src/validation.ts` | zod schemas: `scanResultSchema` (REST body; the TCP `scan_result` frame reuses its fields), `uuidSchema`, `hashSchema`, `isoDateTimeSchema`; `MAX_SCAN_HASHES` (10,000) |

## Messaging topology defined here

| Exchange | Type | Use |
| --- | --- | --- |
| `window.events` | topic | Every domain event; its alternate exchange is `window.unroutable` |
| `window.broadcast` | topic | Hints every instance must see (`hashes.updated`) |
| `window.unroutable` | fanout | Catches events no queue is bound for |

| Queue | Bound to |
| --- | --- |
| `window.state-manager` | `scan.received`, `scan.analyzed`, `elimination.reported`, `endpoint.connected`, `endpoint.disconnected`, `connections.present` |
| `window.hash-analyzer` | `scan.persisted` |
| `window.tcp-commander` | `threats.detected`, `scan.received` |

Every service declares this whole topology on start (see `@window/messaging`), so `SUBSCRIPTIONS`
is the single place that decides routing.

## Design

**Typed events end to end.** `EventMap` ties each routing key to its payload, so
`bus.publish(ROUTING_KEY.ScanAnalyzed, payload)` and `bus.on(ROUTING_KEY.ScanAnalyzed, handler)`
are both checked against `ScanAnalyzedEvent`. `MessageBus.on` also checks at runtime that the
service's queue is subscribed to the key.

**Ids that make redelivery harmless.** Payloads carry `scanId` and `commandId`. They are generated
once, by the endpoint or by state-manager, and every consumer uses them as idempotency keys.
`ThreatsDetectedEvent.commandId` is fixed when the event is written to the outbox, so a redelivered
event can never create a second `terminate` command.

**Wire format.** Dates are ISO-8601 strings with a timezone offset (`ISO_DATE_TIME_WITH_OFFSET`), UUIDs and hashes are lowercase (normalized at the
edge), and enum values are the strings shown above.

## Changing a contract

Services are built from one repository, but they may be deployed one at a time. Keep changes
backward compatible:

1. Add new fields as optional, and deploy the consumers first.
2. Make producers send the field.
3. Remove a field only after nothing reads it.
4. A new event needs its routing key in `ROUTING_KEY`, its payload in `EventMap`, and its binding in
   `SUBSCRIPTIONS`. RabbitMQ applies a new binding on the next start of any service.

Bindings can be added but are never removed automatically. Removing one requires a manual unbind
on the broker.

## Performance

Nothing to measure: the library is types and constants. Only the enums and the name maps produce
any JavaScript.
