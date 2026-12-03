# @window/contracts

Everything the services, the UI and the tests must agree on, defined once: domain and API types,
event payloads, exchange, queue and routing-key names, the map of which queue receives which event,
and the TCP frames. Producers and consumers are type-checked against the same definitions, so a
mismatched event is a compile error ([architecture § 4](../../docs/architecture.md#4-shared-libraries)).

Types, constants and the zod schemas shared by REST and TCP; zod is the only runtime dependency, and
`sideEffects: false` keeps it out of bundles that import only types and constants. Used by every
service, `@window/messaging`, `apps/web` and `e2e`.

## Build

```bash
npm run build -w @window/contracts
```

It is built automatically on `npm install` (root `postinstall`). Rebuild it with
`npm run build:libs` after editing, because consumers import the compiled `dist/`.

```bash
npm test -w @window/contracts
```

Unit tests cover the shared schemas (dates, hashes, UUIDs), `toScanReceivedEvent`, and the
topology: every non-broadcast routing key is bound to a queue, and every key has a payload schema.

## Contents

| File | Exports |
| --- | --- |
| `src/endpoint.ts` | `EndpointState` (active, unstable, inactive), `CommunicationType` (REST, TCP), `EliminationStatus` (pending, eliminated, failed); API models `EndpointSummary`, `Threat`, `MaliciousHash`, `ScanCommandResult`, `Page<T>`; `ENDPOINT_SORT_FIELDS`, `EndpointSortField`, `SortDirection`; limits shared by the services: `MAX_ENDPOINT_PAGE_SIZE` (100), `MAX_MALICIOUS_HASH_PAGE_SIZE` (500), `MAX_HASH_DESCRIPTION_LENGTH` (500) |
| `src/scan.ts` | `ScanResult` (output of `scanResultSchema`), `EliminationResult` (output of `eliminationResultSchema`), `HASH_PATTERN`, `STORED_HASH_PATTERN`, `normalizeHashes`, `toScanReceivedEvent`, `scanReceivedMessageId` |
| `src/messaging.ts` | `EXCHANGE`, `ROUTING_KEY`, `RoutingKey`, `EventMap` (routing key → payload), `QUEUE`, `SUBSCRIPTIONS` (queue → routing keys), `BINDINGS` (`SUBSCRIPTIONS` plus `SCHEDULED_SCAN_KEY`), `scanReceivedRoutingKey`, `BROADCAST_KEYS` |
| `src/tcp.ts` | `endpointFrameSchema` and the `EndpointFrame` derived from it (endpoint → Window), `WindowFrame` (Window → endpoint) |
| `src/validation.ts` | zod schemas: `scanResultSchema` (REST body; the TCP `scan_result` frame reuses its fields), `uuidSchema`, `hashSchema` (new hashes: `HASH_PATTERN`), `storedHashSchema` (any hash Window may hold, `STORED_HASH_PATTERN`; events and `terminate_result`), `isoDateTimeSchema`, `nextExpectedAtSchema` (clamped to `MAX_NEXT_EXPECTED_DAYS`, 30, ahead); `MAX_SCAN_HASHES` (10,000) |
| `src/events.ts` | One payload type per event, derived from its schema (`ScanReceivedEvent`, `ScanRequestedEvent`, `ScanPersistedEvent`, `ScanAnalyzedEvent`, `ThreatsDetectedEvent`, `EliminationReportedEvent`, `EndpointConnectedEvent`, `EndpointDisconnectedEvent`, `ConnectionsPresentEvent`, `HashesUpdatedEvent`, `CommandsPendingEvent`), `eliminationResultSchema` and `EVENT_SCHEMAS`: one zod schema per routing key, the source of `EventMap`; `MessageBus` validates every delivery with it. Hash lists hold at most `MAX_SCAN_HASHES`; `connections.present` lists at most `MAX_PRESENT_CONNECTIONS` (10,000), tcp-commander splits a larger set |

## Messaging topology defined here

| Exchange | Type | Use |
| --- | --- | --- |
| `window.events` | topic | Every domain event; its alternate exchange is `window.unroutable` |
| `window.broadcast` | topic | Hints every instance must see (`hashes.updated`, `commands.pending`) |
| `window.unroutable` | fanout | Catches events no queue is bound for |

| Queue | Bound to |
| --- | --- |
| `window.state-manager` | `scan.received`, `scan.received.scheduled`, `scan.requested`, `scan.analyzed`, `elimination.reported`, `endpoint.connected`, `endpoint.disconnected`, `connections.present` |
| `window.hash-analyzer` | `scan.persisted` |
| `window.tcp-commander` | `threats.detected`, `scan.received` (only reports that answer a command) |

Every service declares this whole topology on start (see `@window/messaging`), so `BINDINGS`
(`SUBSCRIPTIONS` plus `scan.received.scheduled` for state-manager) is the single place that
decides routing. A report that answers no command is published under `scan.received.scheduled`
(`scanReceivedRoutingKey`) with its `type` still `scan.received`, so it skips tcp-commander; see
the architecture doc (§ 6.1) for why that upgrades in any order.

## Design

**Typed events end to end.** `EventMap` ties each routing key to its payload, so
`bus.publish(ROUTING_KEY.ScanAnalyzed, payload)` and `bus.on(ROUTING_KEY.ScanAnalyzed, handler)`
are both checked against `ScanAnalyzedEvent`. `MessageBus.on` also checks at runtime that the
service's queue is subscribed to the key, and parses each delivery with `EVENT_SCHEMAS`, so a
malformed or incompatible payload is parked instead of reaching a handler.

**Ids that make redelivery harmless.** Payloads carry `scanId` and `commandId`. They are generated
once, by the endpoint or by state-manager, and every consumer uses them as idempotency keys.
`ThreatsDetectedEvent.commandId` is fixed when the event is written to the outbox, so a redelivered
event can never create a second `terminate` command.

**Wire format.** Dates are ISO-8601 strings with a timezone offset (`isoDateTimeSchema`; hours 00–23, UTC years 0001–9999), UUIDs and hashes are lowercase (normalized at the
edge), and enum values are the strings shown above.

## Changing a contract

Services are built from one repository, but they may be deployed one at a time. Keep changes
backward compatible:

1. Add new fields as optional in `EVENT_SCHEMAS` (the payload types follow), and deploy the consumers
   first. Event schemas ignore unknown fields, so an older consumer accepts the new field.
2. Make producers send the field.
3. Remove a field only after nothing reads it.
4. A new event needs its routing key in `ROUTING_KEY`, its schema in `EVENT_SCHEMAS` (a compile
   error until it is added; `EventMap` and the payload type derive from it), and its binding in
   `SUBSCRIPTIONS`. RabbitMQ applies a new binding on the next start of any service.

Bindings can be added but are never removed automatically. Removing one requires a manual unbind
on the broker.

## Performance

Each REST or TCP report is parsed by its zod schema, then its `scan.received` event is checked
again when published (`MessageBus.publish`) and once more on delivery. That is linear in the
payload size. Measured on a dev laptop for 10,000 hashes: about 16 ms for the report (with
de-duplication) and 8 ms for each check of its `scan.received` event. Bundles that import only types and
constants (the UI) do not include zod.
