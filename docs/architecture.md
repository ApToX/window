# Window: architecture

|                  |                                                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Purpose**      | How Window is built, why, and what it costs; the basis for review with the team lead                                                                                          |
| **Status**       | Draft for review                                                                                                                                                              |
| **Author**       | Amit Binenfeld                                                                                                                                                                |
| **Last updated** | 2026-11-11                                                                                                                                                                    |
| **Related**      | [requirements.md](requirements.md) (task, clarified and open questions) · [adr/](adr/) (one record per key decision) · [GLOSSARY.md](../GLOSSARY.md) · [README](../README.md) |

- [1. Overview](#1-overview)
- [2. System architecture](#2-system-architecture)
- [3. Services](#3-services)
- [4. Shared libraries](#4-shared-libraries)
- [5. Flows](#5-flows)
- [6. Messaging topology and delivery guarantees](#6-messaging-topology-and-delivery-guarantees)
- [7. Endpoint state](#7-endpoint-state)
- [8. Data model and contracts](#8-data-model-and-contracts)
- [9. Web app](#9-web-app)
- [10. Scalability](#10-scalability)
- [11. Decisions](#11-decisions)
- [12. Assessment and known limitations](#12-assessment-and-known-limitations)
- [13. Points for discussion](#13-points-for-discussion)

---

## 1. Overview

Window collects file-hash scans from endpoint devices, flags known-malicious hashes, and orders the
endpoint to terminate them. It is four NestJS services that communicate mainly through events on
RabbitMQ, a React UI, and one Postgres instance in which each service has its own schema.

- **Ingests scans** from endpoints over REST (`POST /api/scan-results`) or TCP. A scan is a list of
  hashes of files that ran on the device.
- **Tracks endpoint state** (active, unstable, inactive) from the device's connection, its last
  contact and its self-reported next expected time.
- **Matches hashes** against a dynamic, user-managed list of known-malicious hashes.
- **Eliminates threats** by sending a `terminate` command over a persistent TCP connection and
  recording the outcome per hash.
- **Shows it all** in a UI: a sortable, paginated endpoint table, a threats dialog, on-demand scans
  and management of the malicious list.

Each service publishes facts ("a scan was received", "threats were detected") and reacts to the
facts of others. No service calls another to get work done, with one deliberate exception: a scan
requested from the UI is a direct HTTP call to tcp-commander so that the user gets an immediate,
accurate answer ([ADR-008](adr/0008-synchronous-on-demand-scan-request.md)).

The requirement that drove most decisions is **"messages must not be lost, even in the event of
error"**. It is met by combining durable queues, publisher confirms, manual acknowledgement after
the database commit, a retry-then-park policy for failing messages, a transactional outbox, and
idempotent handlers ([ADR-003](adr/0003-at-least-once-delivery-with-outbox.md)). The price is more
moving parts and eventual consistency between services.

**Out of scope:** the endpoint agent itself (`tools/endpoint-simulator` stands in for it), and
authentication and TLS (an open question). How each requirement of the task shaped the design, and
the clarifications that shaped it, are in [requirements.md](requirements.md).

## 2. System architecture

### 2.1 Components and connections

Read top to bottom: clients, the edge services they talk to, the message bus, then the core
services with their database schemas. Blue arrows are events through RabbitMQ, labelled with their
routing keys and pointing from publisher to consumer ([§ 6.1](#61-routing-which-queue-receives-which-event)
lists the exact queue bindings). In dev and tests the endpoint devices are
`tools/endpoint-simulator`.

![System architecture: 4 services, every RabbitMQ event, Postgres](architecture.png)

The synchronous paths are few and deliberate: the UI and endpoints call api-gateway, and the
gateway proxies UI reads to state-manager and hash-analyzer, and on-demand scan requests to
tcp-commander. Everything that changes endpoint data moves through events.

There is one Postgres instance with **one schema per service**. A service never touches another
service's schema, so splitting into separate databases later is a configuration change only
([ADR-004](adr/0004-one-postgres-schema-per-service.md)).

### 2.2 Event chain

What each service publishes, in the order a scan moves through the system. Every arrow goes
through the `window.events` exchange.

```mermaid
flowchart TB
  GW["api-gateway<br/>REST report"] -->|"scan.received"| SM1["state-manager<br/>stores the scan"]
  TCP1["tcp-commander<br/>TCP report"] -->|"scan.received"| SM1
  SM1 -->|"scan.persisted"| HA["hash-analyzer<br/>checks the hashes"]
  HA -->|"scan.analyzed"| SM2["state-manager<br/>stores the threats"]
  SM2 -->|"threats.detected"| TCP2["tcp-commander<br/>sends terminate"]
  TCP2 -->|"elimination.reported"| SM3["state-manager<br/>stores the outcome"]
```

Outside the chain:

- **Connection events** from tcp-commander to state-manager: `endpoint.connected`,
  `endpoint.disconnected` and `connections.present` (see [§ 5.4](#54-connections-and-presence)).
- **`scan.requested`** from tcp-commander to state-manager when a `scan` command is queued, so the
  endpoint list can show that a scan is waiting (see [§ 5.2](#52-on-demand-scan)).
- **`scan.received`** also reaches tcp-commander, which closes the `scan` command a report answers.
- **`hashes.updated`** goes from hash-analyzer to every hash-analyzer instance when the list changes.

## 3. Services

Each service has one job and its own Postgres schema; no service reads another's tables.

| Service           | Role                                                                                                                                                                                | Owns (schema)                              | Consumes                                                                                                                                         | Publishes                                                                                                                                              | Ports                            |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| **api-gateway**   | Public edge for endpoints and the UI. Validates input, publishes reports with broker confirms, proxies reads and scan requests. Stateless, no database.                             | –                                          | –                                                                                                                                                | `scan.received`                                                                                                                                        | 3000 (HTTP, prefix `/api`)       |
| **state-manager** | The only writer of endpoints, scans and threats. Records contact, connections and requested scans, derives state at query time, serves the endpoint read API (sorting, pagination). | `state`: endpoints, scans, threats, outbox | `scan.received`, `scan.requested`, `scan.analyzed`, `elimination.reported`, `endpoint.connected`, `endpoint.disconnected`, `connections.present` | `scan.persisted`, `threats.detected` (transactional outbox)                                                                                            | 3001 (internal HTTP)             |
| **hash-analyzer** | Keeps the known-malicious list (CRUD) and gives verdicts from an in-memory cache.                                                                                                   | `intel`: malicious_hashes                  | `scan.persisted`, `hashes.updated` (broadcast)                                                                                                   | `scan.analyzed`, `hashes.updated`                                                                                                                      | 3002 (internal HTTP)             |
| **tcp-commander** | Holds the endpoints' TCP connections and announces them as leases. Stores and delivers `scan` and `terminate` commands (one open scan per endpoint), relays the answers.            | `commander`: commands, outbox              | `threats.detected`, `scan.received` (closes answered scans)                                                                                      | `endpoint.connected`, `endpoint.disconnected`, `connections.present`, `elimination.reported`, `scan.requested` (outbox), `scan.received` (TCP reports) | 3003 (internal HTTP), 4000 (TCP) |
| **web**           | React + MUI single-page app served by nginx.                                                                                                                                        | –                                          | –                                                                                                                                                | –                                                                                                                                                      | 8080                             |

### 3.1 Why four services

Each service has one reason to change and a different scaling profile. The gateway is stateless
and faces the internet. state-manager is bound by the database. hash-analyzer is bound by memory
and CPU. tcp-commander holds long-lived sockets, which makes it the only stateful service; keeping
it small and separate limits where scaling is hard. The boundaries follow the task's own sections
(reception, state, analysis, elimination).

- **Pros:** each service can be deployed, scaled and reasoned about on its own; the awkward part
  (sockets) is isolated, and everything else scales freely.
- **Cons:** four deployables, four sets of configuration and health checks, for a system that could
  run as one process at small scale. Changes that cross boundaries (for example, a new field in a
  report) touch several services and the shared contracts.
- **Alternative: a modular monolith** (one deployable with internal modules). Simpler to run and
  debug, and enough at small scale. Not chosen because the task asks for microservices, and because
  tcp-commander's sockets and hash-analyzer's memory scale differently from the rest.

### 3.2 One gateway for endpoints and the UI

api-gateway receives endpoint reports and also serves the UI's API, which it forwards to the
internal read APIs of the other services. It gives one public entry point, so validation, CORS and
(later) authentication are handled in one place, and internal services are not exposed.

- **Pros:** one public surface to secure and monitor; internal services can change their APIs
  without the UI noticing.
- **Cons:** endpoint traffic and UI traffic share one service; at large scale they may need
  separate gateways, so that a burst of reports cannot slow the UI. UI reads take an extra network
  hop. A proxied request waits at most `UPSTREAM_TIMEOUT_MS` (10 s) and then answers `504`.

### 3.3 Public REST API

All through api-gateway, prefix `/api`.

| Method                | Path                            | Notes                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST`                | `/scan-results`                 | `{scanId, commandId?, endpointUuid, hashes[], nextExpectedAt}` → `202 {accepted, scanId}` after the broker confirms; `503` (no confirm in 5 s) or `429` (rate limit): retry, same `scanId`. `commandId` when answering a `scan` command. Up to 10,000 hashes (32, 40, 56, 64, 96 or 128 hex characters), 2 MB body. `nextExpectedAt` must carry a timezone offset; more than 30 days ahead is clamped to 30 days. |
| `GET`                 | `/endpoints`                    | `page`, `pageSize` (≤ 100), `sortBy` (`uuid` `state` `lastSeenAt` `nextExpectedAt` `threatsCount` `lastCommunicationType`), `sortDir`. `state` sorts by severity. Proxied to state-manager.                                                                                                                                                                                                                       |
| `GET`                 | `/endpoints/:uuid/threats`      | `page`, `pageSize` (≤ 100). One page of the threats of the endpoint's last scan with their elimination status, ordered by hash, with the `total`. `404` for an unknown endpoint.                                                                                                                                                                                                                                  |
| `POST`                | `/endpoints/:uuid/scan`         | Queues a `scan` command, sent over TCP now or when the endpoint connects → `202 {commandId, alreadyPending}` (a scan still waiting is reused). Proxied to tcp-commander.                                                                                                                                                                                                                                          |
| `GET` `POST` `DELETE` | `/malicious-hashes[/:hash]`     | Manage the known-malicious list. `GET` takes `page` and `pageSize` (default 50, ≤ 500). Proxied to hash-analyzer.                                                                                                                                                                                                                                                                                                 |
| `GET`                 | `/health/live`, `/health/ready` | Liveness · readiness (`503` while RabbitMQ is unreachable).                                                                                                                                                                                                                                                                                                                                                       |

### 3.4 Health checks

Every service exposes `@nestjs/terminus` health checks under its own HTTP prefix (`/api` on
api-gateway, none on the internal services):

- `GET /health/live`: liveness. Checks no dependency, so a Postgres or RabbitMQ outage never
  restarts the process.
- `GET /health/ready`: readiness, `200` or `503` with terminus' `{status, info, error, details}`
  body. Checks `database` (`SELECT 1`) and `rabbitmq` (bus connected and, in a consuming service, its
  consumer channel open); api-gateway has no database and checks only `rabbitmq`. Upstream
  services are not checked, so one service that is down does not make the gateway unready; it fails
  just its own proxied reads with `502`. Compose health checks use the readiness endpoints.

### 3.5 Code layout

Every service has the same NestJS shape: `main.ts` bootstraps only; `config/` (typed `registerAs`
configs injected via `<name>Config.KEY`), `database/` (an async provider that runs migrations before
anything injects the database), `messaging/` and `health/` are infrastructure modules; each feature
is a folder with its module, controller, service, zod request schemas and `*.spec.ts` unit tests. Integration
tests sit in `test/*.int-spec.ts`. Each service and lib has its own README with its configuration,
API, design, data and tests.

| Service         | Feature folders                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `api-gateway`   | `scan-results`, `endpoints`, `malicious-hashes`, `upstream`                                                             |
| `state-manager` | `scans` (write side), `connections` (who is connected), `endpoints` (read side)                                         |
| `hash-analyzer` | `malicious-hashes` (list, CRUD, cache), `analysis` (verdicts)                                                           |
| `tcp-commander` | `connections` (TCP server, protocol, presence, event consumer), `commands` (repository), `scan-requests` (internal API) |

Consumers register their handlers in `onModuleInit`, and `MessagingModule` starts consuming in
`onApplicationBootstrap`. Nest runs that hook in the deepest modules first, so the bus is up before
tcp-commander opens its TCP port, and an endpoint can never report before Window can publish.

## 4. Shared libraries

Three npm workspaces in `libs/` hold everything the services must agree on.

| Library             | What it holds                                                                                                                                                                                                                               | Use it when                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `@window/contracts` | Domain types (`EndpointSummary`, `Threat`, `ScanResult`…), event payloads (`EventMap`), `EXCHANGE` and `ROUTING_KEY` names, the queue-to-routing-key map (`SUBSCRIPTIONS`), hash rules and the TCP frames (`EndpointFrame`, `WindowFrame`). | Adding or changing an event, an API model or a TCP frame. Start here.           |
| `@window/messaging` | `MessageBus`: declares the whole RabbitMQ topology, publishes with confirms, consumes with manual ack, retry (`Q.retry`, 5 s TTL, 10 attempts) and parking (`Q.parking`). `NonRetryableError` parks a message at once.                      | Publishing or consuming any event.                                              |
| `@window/database`  | Postgres access (`Database`, `Queryable`), a per-schema migrator (`migrate`), the transactional outbox (`outboxMigration`, `enqueue`, `OutboxRelay`), `isPermanentDbError`, and `createInProcessDatabase` (in-process PGlite) for tests.    | Any SQL, migration, or event that must be published atomically with a DB write. |

The libs are consumed from their `dist/` builds, which `npm install` produces (root `postinstall`);
rebuild them with `npm run build:libs` after editing one.

**A monorepo with shared contracts.** All services, the UI, the shared libraries, the simulator and
the end-to-end tests live in one repository, so producers and consumers are type-checked against
the same definitions: a mismatched event is a compile error instead of a production incident.

- **Pros:** contract changes are made and reviewed in one place, and the compiler finds every
  affected service; one set of tooling for build, lint, formatting and tests.
- **Cons:** services are coupled at build time through the contracts library. Deploying them
  independently needs care when a contract changes: add fields first, remove them later. The
  repository grows with every service.

## 5. Flows

### 5.1 REST scan → analysis → elimination (happy path)

```mermaid
sequenceDiagram
  autonumber
  participant EP as Endpoint
  participant GW as api-gateway
  participant MQ as RabbitMQ
  participant SM as state-manager
  participant HA as hash-analyzer
  participant TCP as tcp-commander

  EP->>GW: POST /api/scan-results {scanId, endpointUuid, hashes, nextExpectedAt}
  GW->>MQ: publish scan.received (persistent, wait for confirm)
  MQ-->>GW: confirm
  GW-->>EP: 202 {accepted, scanId}
  Note over EP,GW: No confirm within 5 s → 503. The endpoint retries with the same scanId.

  MQ->>SM: scan.received
  SM->>SM: TX: upsert endpoint, insert scan (ON CONFLICT DO NOTHING), outbox += scan.persisted
  SM-->>MQ: ack
  SM->>MQ: outbox relay publishes scan.persisted

  MQ->>HA: scan.persisted
  HA->>HA: filter hashes against the in-memory Set
  HA->>MQ: publish scan.analyzed (confirm)
  HA-->>MQ: ack

  MQ->>SM: scan.analyzed
  SM->>SM: TX: mark scan analysed, insert threats (pending), outbox += threats.detected
  SM-->>MQ: ack
  SM->>MQ: outbox relay publishes threats.detected

  MQ->>TCP: threats.detected
  TCP->>TCP: store terminate command (idempotent by commandId)
  TCP-->>MQ: ack
  TCP->>EP: {"type":"terminate", commandId, scanId, hashes}
  EP->>TCP: {"type":"terminate_result", commandId, results}
  TCP->>MQ: publish elimination.reported (confirm)
  TCP->>TCP: mark command completed
  TCP->>EP: {"type":"ack", ref: commandId}

  MQ->>SM: elimination.reported
  SM->>SM: threats.status = eliminated | failed (eliminated is final), the answer counts as contact
```

- The gateway normalises the report (hashes lowercased and de-duplicated, ids lowercased) and adds
  `receivedAt` and `communicationType`; tcp-commander does the same for a TCP `scan_result`.
- A **clean scan** (empty hash list) is stored as analysed with a threats count of 0 in the same
  transaction; no `scan.persisted` is sent.
- The `commandId` of `threats.detected` is generated once, inside the outbox row, so every
  redelivery carries the same id and tcp-commander stores the `terminate` once.
- Verdicts for a scan state-manager does not know are parked at once (`NonRetryableError`).
- `scanId` comes from the endpoint, so it is checked against the reporting endpoint: a report
  reusing another endpoint's `scanId` is parked at once, and elimination results only change the
  reporting endpoint's threats.

### 5.2 On-demand scan

Commands go over TCP; the endpoint answers over REST, naming the command it answers. A
`scan_result` frame over TCP is still accepted and handled the same way.

```mermaid
sequenceDiagram
  autonumber
  participant UI as React UI
  participant GW as api-gateway
  participant TCP as tcp-commander
  participant EP as Endpoint
  participant MQ as RabbitMQ
  participant SM as state-manager

  UI->>GW: POST /api/endpoints/:uuid/scan
  GW->>TCP: POST /endpoints/:uuid/scan (internal HTTP)
  TCP->>TCP: TX: store a scan command (or reuse the open one), outbox += scan.requested
  TCP-->>GW: 202 {commandId, alreadyPending}
  GW-->>UI: 202 {commandId, alreadyPending}
  TCP->>MQ: outbox relay publishes scan.requested
  MQ->>SM: scan.requested: endpoint shows "scan requested"
  TCP->>EP: {"type":"scan", commandId} (now if connected, else on its next hello)

  EP->>GW: POST /api/scan-results {scanId, commandId, hashes, nextExpectedAt}
  GW->>MQ: publish scan.received (confirm)
  GW-->>EP: 202
  MQ->>TCP: scan.received with commandId
  TCP->>TCP: mark the command completed
  Note over MQ,SM: state-manager handles the report as in 5.1 and clears "scan requested"
```

The request is a synchronous call, so the UI learns whether a scan was already waiting
([ADR-008](adr/0008-synchronous-on-demand-scan-request.md)). The command is stored before `202` is
returned; if tcp-commander is down the UI gets an error and the user can retry, so a request is
never silently dropped. `scan.requested` can arrive after the report that answers it; state-manager
ignores it then (it remembers the `commandId` each scan answered). An unanswered command is sent
again after 60 s and on every reconnect.

### 5.3 Endpoint offline: command delivered on reconnect

```mermaid
sequenceDiagram
  autonumber
  participant MQ as RabbitMQ
  participant TCP as tcp-commander
  participant DB as commander.commands
  participant EP as Endpoint

  MQ->>TCP: threats.detected (endpoint not connected)
  TCP->>DB: INSERT command (sent_at NULL)
  TCP-->>MQ: ack, so the message is not held or retried forever

  EP->>TCP: connect + hello
  TCP->>DB: SELECT open commands of this endpoint
  TCP->>EP: terminate (sent_at = now)
  Note over TCP,EP: Connection drops before the answer arrives
  EP->>TCP: reconnect + hello
  TCP->>EP: terminate again (open commands are resent on every hello)
  EP->>TCP: terminate_result
  TCP->>DB: completed_at = now
```

Commands are rows, not in-memory messages ([ADR-007](adr/0007-commands-persisted-until-answered.md)).
An instance that consumes a command but does not hold the endpoint's socket leaves it for the
instance that does, which sends it on its sweep (every 5 s), or on the endpoint's next `hello`.

### 5.4 Connections and presence

An endpoint is active while it holds a TCP connection, even when nothing is sent. tcp-commander
publishes each connection, and treats it as a lease so that a crash cannot leave an endpoint marked
as connected forever ([ADR-006](adr/0006-tcp-connections-as-leases.md)).

```mermaid
sequenceDiagram
  autonumber
  participant EP as Endpoint
  participant TCP as tcp-commander
  participant MQ as RabbitMQ
  participant SM as state-manager

  EP->>TCP: connect + {"type":"hello", endpointUuid, nextExpectedAt?}
  TCP->>MQ: publish endpoint.connected {connectionId, connectedUntil = now + 90 s} (confirm)
  Note over TCP,EP: Not confirmed: error frame and close, the endpoint reconnects later
  TCP-->>EP: {"type":"welcome"}, then any open commands
  MQ->>SM: create the endpoint if new, record the connection, last seen = hello
  loop every 30 s while connected
    TCP->>MQ: connections.present {connections, connectedUntil}
    MQ->>SM: extend connected_until, last seen = now
  end
  alt connection closes
    TCP->>MQ: endpoint.disconnected {connectionId}
    MQ->>SM: clear the connection (same connectionId only), last seen = disconnect time
  else tcp-commander crashes
    Note over SM: No more presence: connected_until passes and the endpoint is no longer connected
  end
```

Each event names its connection, so a late or repeated event of an older connection changes
nothing: a reconnect replaces the connection id, and a disconnect clears it, so a presence event
still in flight cannot revive it. When an endpoint reconnects before its old socket timed out,
tcp-commander closes the old socket. A frame longer than `MAX_FRAME_BYTES` (2 MiB) closes the
connection.

### 5.5 Failure handling: retry, then park

```mermaid
sequenceDiagram
  autonumber
  participant MQ as window.state-manager
  participant C as state-manager consumer
  participant R as window.state-manager.retry
  participant P as window.state-manager.parking

  MQ->>C: deliver message
  C->>C: handler throws (e.g. DB down)
  C->>R: copy with x-window-retry-count + 1 (wait for confirm)
  C-->>MQ: ack original
  Note over R: TTL 5 s, then dead-letters back
  R->>MQ: message returns
  MQ->>C: deliver again (attempt 1..10)
  alt succeeds
    C-->>MQ: ack
  else NonRetryableError, Postgres data error, no handler, invalid JSON or payload, or attempt > 10
    C-->>MQ: nack(requeue = false)
    MQ->>P: dead-letter (at-least-once)
    Note over P: Waits for an operator, nothing is dropped
  end
```

If the broker cannot take the retry copy, the original is requeued instead.

## 6. Messaging topology and delivery guarantees

### 6.1 Routing: which queue receives which event

Every service publishes to one topic exchange. Each consuming service has one durable quorum queue,
bound to the routing keys it handles; all instances of a service share that queue (competing
consumers). The routing key is also the message `type`.

```mermaid
flowchart LR
  P["Publishers<br/>api-gateway<br/>tcp-commander<br/>state-manager (outbox)<br/>hash-analyzer"]
  EX{{"window.events<br/>topic exchange"}}

  QSM["queue<br/>window.state-manager"]
  QHA["queue<br/>window.hash-analyzer"]
  QTC["queue<br/>window.tcp-commander"]
  QUN["queue<br/>window.unroutable"]

  SM(["state-manager"])
  HA(["hash-analyzer"])
  TC(["tcp-commander"])
  OPS(["operator"])

  P --> EX
  EX -->|"scan.received<br/>scan.requested<br/>scan.analyzed<br/>elimination.reported<br/>endpoint.connected<br/>endpoint.disconnected<br/>connections.present"| QSM --> SM
  EX -->|"scan.persisted"| QHA --> HA
  EX -->|"threats.detected<br/>scan.received"| QTC --> TC
  EX -.->|"no binding matched<br/>(alternate exchange)"| QUN -.-> OPS
```

| Routing key             | Publisher                  | Consumer                     | Carries                                                                                               |
| ----------------------- | -------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `scan.received`         | api-gateway, tcp-commander | state-manager, tcp-commander | `scanId`, `commandId?`, `endpointUuid`, `hashes`, `nextExpectedAt`, `communicationType`, `receivedAt` |
| `scan.requested`        | tcp-commander (outbox)     | state-manager                | `commandId`, `endpointUuid`, `requestedAt`                                                            |
| `scan.persisted`        | state-manager (outbox)     | hash-analyzer                | `scanId`, `endpointUuid`, `hashes`                                                                    |
| `scan.analyzed`         | hash-analyzer              | state-manager                | `scanId`, `endpointUuid`, `maliciousHashes`                                                           |
| `threats.detected`      | state-manager (outbox)     | tcp-commander                | `commandId`, `scanId`, `endpointUuid`, `hashes`                                                       |
| `elimination.reported`  | tcp-commander              | state-manager                | `commandId`, `scanId`, `endpointUuid`, `results[]`, `receivedAt`, `nextExpectedAt?`                   |
| `endpoint.connected`    | tcp-commander              | state-manager                | `endpointUuid`, `connectionId`, `connectedAt`, `connectedUntil`, `nextExpectedAt?`                    |
| `endpoint.disconnected` | tcp-commander              | state-manager                | `endpointUuid`, `connectionId`, `disconnectedAt`                                                      |
| `connections.present`   | tcp-commander              | state-manager                | `at`, `connectedUntil`, list of (`endpointUuid`, `connectionId`)                                      |
| `hashes.updated`        | hash-analyzer              | every hash-analyzer instance | `changedAt`, on the `window.broadcast` exchange                                                       |

`hashes.updated` takes a separate path: hash-analyzer publishes it to the `window.broadcast`
exchange, and every hash-analyzer instance has its own exclusive, auto-deleted queue there, so all
of them reload the list (not just one). Broadcasts are hints: a failed broadcast handler is logged
and not retried, because the 30 s timer reloads the list anyway.

### 6.2 Failure handling: the same pattern for each queue

`Q` stands for any of the three work queues above, e.g. `window.state-manager`.

```mermaid
flowchart LR
  Q["queue Q"] --> H{"handler"}
  H -->|"succeeded"| ACK(["ack: done"])
  H -->|"failed, attempt ≤ 10"| R["queue Q.retry<br/>waits 5 s"]
  R -->|"TTL expired"| Q
  H -->|"failed for good:<br/>bad data or attempt > 10"| PK["queue Q.parking<br/>kept for an operator"]
```

A failed message is copied to `Q.retry` (with its attempt count) before the original is
acknowledged, so a crash in between can only duplicate it, never lose it. RabbitMQ itself also
parks a message that keeps crashing its consumer (quorum delivery limit of 50).

How "messages must not be lost" is met:

| Risk                                                    | Mitigation                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Broker restarts                                         | Durable exchanges, **quorum** queues, `persistent` messages.                                                                                                                                                                                                                                                                             |
| Publish lost in flight                                  | **Publisher confirms**. REST returns `202` only after the confirm, and `503` after 5 s without one. TCP sends `ack` to the endpoint only after the confirm.                                                                                                                                                                              |
| Publisher starts before the consumer declares its queue | **Every service declares the whole topology** on start (`SUBSCRIPTIONS` in contracts). Anything still unroutable goes to the alternate exchange and `window.unroutable`, not the void.                                                                                                                                                   |
| Consumer crashes mid-handler                            | **Manual ack** after the DB commit. An unacked message is redelivered.                                                                                                                                                                                                                                                                   |
| Handler keeps failing                                   | Retry queue (5 s TTL, 10 attempts), then the **parking** queue. A Postgres outage does not count toward the 10 ([ADR-009](adr/0009-dependency-outages-do-not-use-up-retries.md)): those messages wait however long it lasts. Dead-lettering uses the `at-least-once` strategy. A quorum `x-delivery-limit` parks crash-looping messages. |
| DB committed but event not published (dual write)       | **Transactional outbox** in state-manager and tcp-commander. A relay publishes a batch and awaits its confirms together, claiming rows with `FOR UPDATE SKIP LOCKED`, so several instances can relay. Published rows are purged after 24 h.                                                                                              |
| Redelivery and duplicates (a cost of at-least-once)     | **Idempotent consumers**: `scanId` and `commandId` primary keys with `ON CONFLICT DO NOTHING`, analysis applied only once (`analyzed_at IS NULL`), status updates that replay safely.                                                                                                                                                    |
| Events from parallel consumers arrive out of order      | `last_seen_at` and `last_contact_at` only move forward; the newest report or `hello` sets the endpoint fields, the newest scan `last_scan_id`. `receivedAt` is the ingestion time.                                                                                                                                                       |
| Endpoint offline when a command is issued               | The command is persisted in `commander.commands` and delivered on `hello`. It is resent if unanswered after 60 s or after a reconnect. Repeated scan requests share one open command.                                                                                                                                                    |
| Disconnect never reported (crash, broker down)          | Connections are **leases**: `connections.present` extends them every 30 s, and one that is not extended expires after 90 s.                                                                                                                                                                                                              |
| Connection events late or repeated                      | Each carries its `connectionId`. An older `endpoint.connected` is ignored, and a disconnect or presence event applies only to the connection it names.                                                                                                                                                                                   |

### 6.3 The malicious list cache in hash-analyzer

Each hash-analyzer instance loads the whole list into a `Set` in memory and checks hashes against
it. When the list changes, the `hashes.updated` broadcast tells every instance to reload, and a
30 s timer (`HASH_REFRESH_INTERVAL_MS`) reloads it anyway in case a broadcast is missed. Every
report has to be checked against the list, so a lookup in memory avoids a database round trip per
hash.

**How reloads stay consistent.** A reload can be triggered by the instance's own change, by a
broadcast, or by the timer, and these can come at the same time. If two reads ran at once, the one
that started first, before a hash was added, could finish last and replace the newer list; the
instance would then report that hash as clean until the next reload, without any error. So all of
them go through one single-flight `reloadCache()`: at most one read runs and at most one waits behind it.
Every caller is answered by a read that started after it asked. Requests that arrive during a read
share the one queued read, so a burst of changes costs two reads per instance, and only one copy of
the rows is in memory at a time.

**The instance that makes a change uses it before the API responds,** without waiting for a read.
It applies the add or delete to its `Set` right after the commit and records it in a short change
log with a sequence number. A read notes the latest sequence number before it sends its query;
when it finishes, it re-applies the logged changes after that number to the fresh `Set` before
swapping it in, and drops the older ones, which its snapshot already has. So a read that started
before a change cannot undo it, and a failed read leaves the change in place. The other instances
reload when the broadcast reaches them.

- **Pros:** very fast verdicts, with no database load per report; instances scale out freely, each
  with its own copy.
- **Cons:**
  - After a change, the other instances may use the old list briefly (one full read after the
    broadcast: milliseconds for a small list, seconds at 1M hashes; up to 30 s if a broadcast is
    missed).
  - Every instance holds the whole list: about 105 MB of heap per million SHA-256 hashes. A whole
    container measured more: in the stress test (`npm run stress`, 1M hashes, three instances on
    Docker Desktop), each used about 400–600 MB after a reload and up to 1.3 GB during a burst of
    changes. Beyond a few million hashes, a Bloom filter in front of a database lookup, or sharding
    by hash prefix, would be needed.
  - Single-flight reloads do not reduce the work for a single change: each change is still a full
    read of the list on every instance (started by the broadcast), and the timer re-reads the whole
    list every 30 s even when nothing changed. With 1M hashes this is the limit the stress test hit
    first (see [§ 12.2, item 12](#122-known-limitations-and-risks)).
  - A report analysed before a hash was added is not re-checked later.

The list starts with five seeded entries (the EICAR test file as MD5, SHA-1 and SHA-256, and two
demo samples) that the endpoint simulator also uses.

## 7. Endpoint state

State is **calculated in SQL when queried** from `now`, `connected_until`, `next_expected_at`,
`last_seen_at` and `INACTIVE_AFTER_MS` (default 1 day). It is never stored, so it cannot go stale
and no scheduler is needed ([ADR-005](adr/0005-endpoint-state-computed-at-read-time.md)). It can
still be sorted (by severity: active, unstable, inactive) and paginated in the database.

| State        | Rule                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------- |
| **active**   | Connected over TCP (`connected_until > now`), or `now ≤ next_expected_at`.                                                |
| **unstable** | Otherwise, and last seen (`last_seen_at`) less than `INACTIVE_AFTER_MS` ago. No next expected time yet counts as overdue. |
| **inactive** | Otherwise.                                                                                                                |

**Contact** is any valid, identified communication: a scan report (REST or TCP), a TCP `hello` or
`terminate_result`, and, while connected, each presence announcement; the disconnect time is the
last contact of a connection. Its latest time is `last_seen_at` ("Last seen" in the UI). Only
reports, `hello` and `terminate_result` carry endpoint data; the latest of those is
`last_contact_at`, and it decides which message sets `next_expected_at` and
`last_communication_type`, so a report processed after a presence check still applies. A message
without a next expected time keeps the previous one.

```mermaid
stateDiagram-v2
  [*] --> Active: first contact (REST report or TCP hello) creates the endpoint
  Active --> Unstable: not connected and past nextExpectedAt (or never gave one)
  Unstable --> Inactive: now − lastSeenAt ≥ INACTIVE_AFTER (1 day, configurable)
  Unstable --> Active: connects over TCP, or reports a future nextExpectedAt
  Inactive --> Active: connects over TCP, or reports a future nextExpectedAt
```

## 8. Data model and contracts

### 8.1 Persistence (one Postgres, a schema per service)

**`state` schema** (state-manager). An endpoint has many scans; a scan has the threats it found.

```mermaid
erDiagram
  ENDPOINTS ||--o{ SCANS : "reports"
  SCANS ||--o{ THREATS : "finds"

  ENDPOINTS {
    uuid uuid PK "generated on the endpoint"
    timestamptz created_at
    timestamptz last_seen_at "latest contact, presence included"
    timestamptz last_contact_at "latest report, hello or terminate answer"
    timestamptz next_expected_at "NULL until the endpoint gives one"
    text last_communication_type "REST | TCP"
    uuid last_scan_id "newest scan, no FK (circular)"
    timestamptz last_scan_received_at "received_at of last_scan_id"
    uuid connection_id "latest TCP connection, NULL once closed"
    timestamptz connected_at
    timestamptz connected_until "lease, extended while connected"
    uuid scan_command_id "open scan command, NULL once answered"
    timestamptz scan_requested_at
  }
  SCANS {
    uuid id PK "scanId, the idempotency key"
    uuid endpoint_uuid FK
    text communication_type "REST | TCP"
    timestamptz received_at
    timestamptz next_expected_at
    text_array hashes
    timestamptz analyzed_at "NULL until verdicts arrive"
    int malicious_count "the threats count"
    uuid command_id "scan command this scan answered"
  }
  THREATS {
    uuid scan_id PK, FK
    text hash PK
    uuid endpoint_uuid FK "endpoint that sent the scan, not indexed"
    text status "pending | eliminated | failed"
    timestamptz detected_at
    timestamptz updated_at
  }
```

**Single-table schemas and the outbox.** None of these relate to another table: services refer to
each other's data only by id, inside messages. Both `state` and `commander` have an `outbox`.

```mermaid
erDiagram
  OUTBOX {
    bigserial id PK "state and commander schemas"
    uuid message_id
    text routing_key
    jsonb payload
    timestamptz created_at
    timestamptz published_at "NULL until relayed, purged after 24 h"
  }
  MALICIOUS_HASHES {
    text hash PK "intel schema, any 32-128 lowercase hex; new entries MD5 to SHA-512"
    text description "nullable"
    timestamptz created_at
  }
  COMMANDS {
    uuid id PK "commander schema, commandId"
    uuid endpoint_uuid
    text type "scan | terminate, one open scan per endpoint"
    jsonb payload "scanId and hashes for terminate"
    timestamptz created_at
    timestamptz sent_at
    int send_count
    timestamptz completed_at "set when the endpoint answers"
  }
```

Migrations are `{id, sql}` per schema; ids sort, and a shipped id is never renamed.

### 8.2 Event payloads (`libs/contracts`)

In the order of the event chain ([§ 2.2](#22-event-chain)). Each one carries the ids the next step
needs; `scanId` and `commandId` are what make redelivery harmless. `EVENT_SCHEMAS` holds a zod schema
per routing key, and `MessageBus` checks every delivery against it before the handler runs.

```mermaid
classDiagram
  direction TB

  class ScanReceivedEvent {
    <<scan.received>>
    scanId
    commandId?
    endpointUuid
    hashes
    nextExpectedAt
    communicationType: REST|TCP
    receivedAt
  }
  class ScanPersistedEvent {
    <<scan.persisted>>
    scanId
    endpointUuid
    hashes
  }
  class ScanAnalyzedEvent {
    <<scan.analyzed>>
    scanId
    endpointUuid
    maliciousHashes
  }
  class ThreatsDetectedEvent {
    <<threats.detected>>
    commandId
    scanId
    endpointUuid
    hashes
  }
  class EliminationReportedEvent {
    <<elimination.reported>>
    commandId
    scanId
    endpointUuid
    results: EliminationResult[]
    receivedAt
    nextExpectedAt?
  }
  class EliminationResult {
    hash
    status: eliminated|failed
  }
  class ScanRequestedEvent {
    <<scan.requested>>
    commandId
    endpointUuid
    requestedAt
  }
  class EndpointConnectedEvent {
    <<endpoint.connected>>
    endpointUuid
    connectionId
    connectedAt
    connectedUntil
    nextExpectedAt?
  }
  class EndpointDisconnectedEvent {
    <<endpoint.disconnected>>
    endpointUuid
    connectionId
    disconnectedAt
  }
  class ConnectionsPresentEvent {
    <<connections.present>>
    at
    connectedUntil
    connections: endpointUuid + connectionId[]
  }
  class HashesUpdatedEvent {
    <<hashes.updated>>
    changedAt
  }

  ScanReceivedEvent --> ScanPersistedEvent : state-manager
  ScanPersistedEvent --> ScanAnalyzedEvent : hash-analyzer
  ScanAnalyzedEvent --> ThreatsDetectedEvent : state-manager
  ThreatsDetectedEvent --> EliminationReportedEvent : tcp-commander
  EliminationReportedEvent *-- EliminationResult
```

The connection events and `scan.requested` stand apart: tcp-commander tells state-manager which
endpoints are connected (see [§ 5.4](#54-connections-and-presence)) and which have a scan waiting.

### 8.3 HTTP API models

```mermaid
classDiagram
  direction TB

  class ScanResult {
    <<POST /api/scan-results body>>
    scanId: uuid
    commandId?: uuid
    endpointUuid: uuid
    hashes: string[]
    nextExpectedAt: ISO-8601 with offset
  }
  class EndpointSummary {
    <<UI row: GET /api/endpoints>>
    uuid
    state: active|unstable|inactive
    lastSeenAt
    nextExpectedAt: ISO-8601 | null
    connected: boolean
    threatsCount: number | null
    lastCommunicationType
    scanRequestedAt: ISO-8601 | null
  }
  class ScanCommandResult {
    <<POST /api/endpoints/:uuid/scan>>
    commandId
    alreadyPending: boolean
  }
  class Threat {
    <<GET /api/endpoints/:uuid/threats>>
    hash
    status: pending|eliminated|failed
    detectedAt
    updatedAt
  }
  class Page~T~ {
    <<paged list>>
    items: T[]
    total
    page
    pageSize
  }
  class MaliciousHash {
    <<GET /api/malicious-hashes>>
    hash
    description: string | null
    createdAt
  }

  Page~T~ o-- EndpointSummary : items
  Page~T~ o-- MaliciousHash : items
  Page~T~ o-- Threat : items
  EndpointSummary ..> Threat : threatsCount, details on click
```

`threatsCount` is `null` while the last scan is being analysed, so "not checked yet" never looks
clean. `scanRequestedAt` is set while a requested scan has not been answered. The gateway turns a
`ScanResult` into a `ScanReceivedEvent` by adding `receivedAt` and `communicationType`. `scanId` is
required, so a retried report is counted once.

### 8.4 TCP protocol

Newline-delimited JSON over one long-lived connection that the endpoint opens; types in
`libs/contracts/src/tcp.ts`.

| Direction         | Frame                                                                                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| endpoint → Window | `hello {endpointUuid, nextExpectedAt?}` (always first)                                                                                                                              |
| Window → endpoint | `welcome`, `scan {commandId}`, `terminate {commandId, scanId, hashes}`                                                                                                              |
| endpoint → Window | `terminate_result {commandId, scanId, results, nextExpectedAt?}`; `scan_result {commandId?, scanId, hashes, nextExpectedAt}` is accepted, but scans are normally answered over REST |
| Window → endpoint | `ack {ref}` (durably queued) · `error {ref?, message}` (resend later)                                                                                                               |

## 9. Web app

`apps/web` is a React + MUI + TanStack Query single-page app, built with Vite and served by nginx,
that talks only to api-gateway's `/api`. Details: [apps/web/README.md](../apps/web/README.md).

| Folder                       | Contents                                                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/`                       | App shell (header, tabs), providers, MUI theme, light/dark toggle.                                                                                             |
| `features/home/`             | The landing page, which explains the report, analyse and eliminate steps.                                                                                      |
| `features/endpoints/`        | `api.ts` (fetch calls), `hooks.ts` (`useEndpoints`, `useThreats`), `EndpointsPage`, and components: table, threats dialog, state and elimination chips.        |
| `features/malicious-hashes/` | `api.ts`, `hooks.ts` (`useMaliciousHashes`, `useAddMaliciousHash`), `MaliciousHashesPage`, table and add dialog.                                               |
| `shared/`                    | HTTP client (`request`, `ApiError`), query client, formatting, notifications, common components (`ConfirmDialog`, `CopyButton`, `QueryError`, `RelativeTime`). |

Rules to keep:

- Features import only from `shared/`, never from each other or from `app/`.
- Each feature keeps the same split: `api.ts` for HTTP, `hooks.ts` for queries and mutations, a
  page, and `components/`.
- Server state lives in TanStack Query only. Lists refetch every 10 s (`REFRESH_INTERVAL_MS`) so
  endpoint state and elimination results stay current; there is no websocket push.
- Sorting and pagination are done by the server; the table passes `page`, `pageSize`, `sortBy` and
  `sortDir` through.

## 10. Scalability

| Component         | Horizontally scalable?                                    | How                                                                                                                                                                                                                                                                                                                                                                             | Limits and drawbacks                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **api-gateway**   | ✅ Yes                                                    | Stateless. Run N replicas behind an HTTP load balancer.                                                                                                                                                                                                                                                                                                                         | None of note. Each replica holds one AMQP connection.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **hash-analyzer** | ✅ Yes                                                    | Competing consumers on `window.hash-analyzer`. Each replica caches the list and reloads it on the `hashes.updated` broadcast (one exclusive queue per replica), plus a 30 s timer.                                                                                                                                                                                              | **Brief staleness** and **memory per replica** ([§ 6.3](#63-the-malicious-list-cache-in-hash-analyzer)). Beyond a few million hashes, use a Bloom filter in front of an indexed DB lookup, or shard by hash prefix (adds a routing hop).                                                                                                                                                                                                                                             |
| **state-manager** | ✅ Consumers yes; the database is the ceiling             | Competing consumers. Correctness under concurrency comes from the database (upserts, `ON CONFLICT`, guarded updates), not from ordering. Several outbox relays can run at once thanks to `FOR UPDATE SKIP LOCKED`.                                                                                                                                                              | **Single Postgres primary** carries all writes and the read API. Next steps: read replicas for `GET /endpoints`; time-partition `scans` and `threats`; a materialised state column with a sweeper if sorting by state becomes too slow; keyset instead of offset pagination for deep pages. Events can be applied in any order across replicas; the guards handle it, but they cost an extra condition per write. One instance keeps up to about 80–110 reports/s (§ 12.2, item 13). |
| **tcp-commander** | ⚠️ Yes, with caveats: it is the only **stateful** service | Each replica holds some sockets; put an **L4 (TCP) load balancer** in front. Commands are stored in Postgres, not in memory. The replica that consumes a command delivers it at once only if it holds the socket. Otherwise the replica that does picks it up on its **sweep** (every 5 s), or on the endpoint's next `hello`. Each replica announces only its own connections. | **Delivery latency** of up to the sweep interval when the command lands on another replica. **DB polling** cost grows with connected endpoints × replicas. **Rebalancing**: a replica restart drops its sockets; endpoints reconnect (with backoff) to another replica. A replica that **crashes** leaves its endpoints shown as connected until their lease runs out (90 s). Better options are in the next section.                                                                |
| **RabbitMQ**      | ✅ Cluster                                                | Quorum queues are already used, so a 3-node cluster replicates every queue with no code change.                                                                                                                                                                                                                                                                                 | Quorum queues cost more disk and network than classic queues. Ordering is per queue only, which the consumers don't rely on.                                                                                                                                                                                                                                                                                                                                                         |
| **Postgres**      | ⚠️ Vertically, plus HA                                    | Primary with replicas (e.g. Patroni). Schemas per service allow one database per service later.                                                                                                                                                                                                                                                                                 | Write throughput is bounded by one primary per database.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **web**           | ✅ Yes                                                    | Static files behind nginx or a CDN.                                                                                                                                                                                                                                                                                                                                             | –                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### Making tcp-commander delivery instant across replicas

| Option                                                                                                                                                    | Gain                                                          | Drawbacks                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Postgres `LISTEN/NOTIFY`** on command insert. Each replica listens and delivers if it holds the socket.                                                 | Delivery in milliseconds, little code, no new infrastructure. | Needs a dedicated connection per replica. A NOTIFY is lost if a replica is down, so the sweep stays as a fallback.                                                    |
| **Per-replica routing queues**: a replica registers `endpointUuid → replicaId` on `hello`, and commands are routed to `window.tcp-commander.<replicaId>`. | Push delivery and no polling.                                 | Needs a registry (DB table or cache) with TTL and cleanup. Messages for a replica that died must be re-routed. More moving parts and more failure modes.              |
| **Consistent hashing** of `endpointUuid` to a replica, both in the TCP load balancer (endpoint lands on its owner) and in the command routing.            | Deterministic ownership, no registry.                         | Scaling out or in moves ownership and forces reconnects. Needs an LB that can hash on an application-level id, which plain L4 can't (the id is in the `hello` frame). |

## 11. Decisions

The decisions that are hard to reverse, surprising, and a real trade-off each have an
[Architecture Decision Record](adr/) with its context, alternatives and consequences:

| ADR                                                         | Decision                                                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [001](adr/0001-choreography-over-rabbitmq.md)               | Services work together through events on RabbitMQ, not direct calls            |
| [002](adr/0002-state-manager-single-writer.md)              | state-manager is the only writer of endpoints, scans and threats               |
| [003](adr/0003-at-least-once-delivery-with-outbox.md)       | Delivery is at least once, with a transactional outbox and idempotent handlers |
| [004](adr/0004-one-postgres-schema-per-service.md)          | One Postgres instance, with one schema per service (Postgres over MongoDB)     |
| [005](adr/0005-endpoint-state-computed-at-read-time.md)     | Endpoint state is computed when it is read, never stored                       |
| [006](adr/0006-tcp-connections-as-leases.md)                | TCP connections are tracked as leases                                          |
| [007](adr/0007-commands-persisted-until-answered.md)        | Commands are stored until the endpoint answers                                 |
| [008](adr/0008-synchronous-on-demand-scan-request.md)       | An on-demand scan request is a synchronous call to tcp-commander               |
| [009](adr/0009-dependency-outages-do-not-use-up-retries.md) | A database outage delays messages instead of using up their retries            |

Smaller decisions are described where they apply: the split into four services
([§ 3.1](#31-why-four-services)), one gateway for endpoints and the UI
([§ 3.2](#32-one-gateway-for-endpoints-and-the-ui)), the monorepo with shared contracts
([§ 4](#4-shared-libraries)) and the in-memory malicious list
([§ 6.3](#63-the-malicious-list-cache-in-hash-analyzer)).

## 12. Assessment and known limitations

### 12.1 Overall assessment

| Area                | Strengths                                                                                                                       | Weaknesses                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Reliability**     | No message is lost at any hop; failures wait in queues or parking instead of being dropped; state corrects itself after crashes | Parked messages need an operator, and there is no replay tool or alerting yet                                                              |
| **Scalability**     | Every service except tcp-commander scales out freely; the broker smooths bursts                                                 | A single Postgres primary is the write ceiling; tcp-commander needs an L4 load balancer and delivers with up to 5 s delay across instances |
| **Correctness**     | Single writer, idempotent handlers, state computed at read time                                                                 | Eventual consistency: the UI can lag a report by a moment                                                                                  |
| **Maintainability** | Clear boundaries, shared typed contracts, three levels of tests (unit, integration, Playwright end-to-end)                      | More code and infrastructure than a monolith; the flow spans several services                                                              |
| **Operations**      | Docker Compose for the whole stack; health checks; one database server                                                          | Four services plus RabbitMQ and Postgres to monitor; no metrics, tracing or alerting yet                                                   |
| **Security**        | One public entry point                                                                                                          | No authentication of endpoints or users and no TLS (open question)                                                                         |

In short, the design trades simplicity for reliability and room to grow. For the stated requirement
that messages must not be lost, that trade is justified. If the expected scale turned out to be
small and fixed, a modular monolith with the same outbox and idempotency rules would be a
reasonable simplification.

### 12.2 Known limitations and risks

| #   | Limitation or risk                                                                                                                                                                                                           | Impact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Mitigation or next step                                                                                                                                                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | No authentication or TLS for endpoints, users or internal traffic                                                                                                                                                            | Anyone who can reach the gateway can submit reports or change the malicious list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Decide scope (see § 13); typical options are mutual TLS or per-endpoint tokens for devices, and SSO for the UI                                                                                                                                                                                        |
| 2   | Parked messages have no alerting or replay                                                                                                                                                                                   | A message that fails ten times waits silently                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Alert on parking queue depth; add a replay command                                                                                                                                                                                                                                                    |
| 3   | No metrics or distributed tracing                                                                                                                                                                                            | Slow or stuck flows are hard to diagnose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Add OpenTelemetry tracing across HTTP and AMQP, and queue depth metrics                                                                                                                                                                                                                               |
| 4   | Single Postgres primary                                                                                                                                                                                                      | Shared failure point and write ceiling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Replication with automatic failover; read replicas for the UI; partition `scans` and `threats` by time                                                                                                                                                                                                |
| 5   | tcp-commander delivery across instances is polled                                                                                                                                                                            | Up to 5 s delay for a command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Postgres `LISTEN/NOTIFY`, or routing per instance ([§ 10](#making-tcp-commander-delivery-instant-across-replicas))                                                                                                                                                                                    |
| 6   | Endpoint and server clocks may differ                                                                                                                                                                                        | "Next expected" is the endpoint's time, while "last seen" is Window's, so an endpoint may look unstable early or late                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Accepted: clocks are assumed NTP-synced. If skew shows up, agree on a tolerance, or have endpoints send an interval instead of a time                                                                                                                                                                 |
| 7   | Endpoints must de-duplicate commands                                                                                                                                                                                         | A repeated `terminate` could be applied twice by a naive client                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Part of the endpoint contract: commands are idempotent by command id                                                                                                                                                                                                                                  |
| 8   | Data is kept indefinitely                                                                                                                                                                                                    | Database growth                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Agree a retention policy; partition and drop old data                                                                                                                                                                                                                                                 |
| 9   | Hashes added later do not re-check past reports                                                                                                                                                                              | A file reported before it was known to be malicious is not flagged retroactively                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Decide whether retroactive matching is needed (see § 13)                                                                                                                                                                                                                                              |
| 10  | `endpoint.connected` events from different tcp-commander instances are ordered by their own clocks                                                                                                                           | If an endpoint reconnects to an instance whose clock is behind by more than the reconnect gap, the new connection is ignored and the endpoint looks disconnected until it reconnects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Accepted: clocks are assumed NTP-synced. If it ever shows up, order connections by a per-endpoint sequence number instead of a timestamp                                                                                                                                                              |
| 11  | state-manager nudges the outbox relay after clean reports and clean verdicts, which write no outbox rows                                                                                                                     | No effect on correctness. Under heavy, mostly clean traffic the relay runs empty passes back to back, holding 1 of 10 pooled connections                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Have `recordScan` and `recordVerdicts` return `true` only when they wrote outbox rows (two lines plus their tests)                                                                                                                                                                                    |
| 12  | Single-flight reloads do not reduce the work for a single change: each change is a full read of the malicious list on every hash-analyzer instance (started by the broadcast), and the 30 s timer re-reads an unchanged list | Negligible with a small list. Measured with 1M hashes (`npm run stress`, three instances on Docker Desktop): a read takes 5–9 s, and cursor batches of 10,000 rows keep each event-loop pause around 85 ms, where one read paused it 0.8–11 s (`tools/perf/hash-reload.mjs`). A container peaks at about 1.3 GB. An add or delete answers once it commits, without waiting for a read. Before reads were batched, an add or delete could wait behind a Set build that blocked the event loop: on podman, 1,000 concurrent adds took 1.0 s at the median and 5.5 s at p95, and none failed. The other instances match a change after their next full read, 6.5–7.7 s after it at the median at 1M hashes on podman; batched reads add 1–2 s to that, since a read takes about a quarter longer. Verdicts stayed correct and no message was lost. Single-flight kept it to 6–7 reads per instance for those 1,000 changes | No decision yet. Options: a version number checked before each read, which makes the timer nearly free; the version in the broadcast, so an instance skips a version it already has; a bulk endpoint for imports; the change itself in the broadcast, so other instances apply it without a full read |
| 13  | One state-manager instance falls behind from about 80–110 scan reports/s; every report costs it two messages (`scan.received`, `scan.analyzed`)                                                                              | Measured with k6 `stress` on Docker Desktop: past that rate its queue grows (82,000 messages), RabbitMQ confirms slow down until api-gateway answers `503` to some reports (3.6% of requests), and report-to-threat time climbs. Accepted reports were not lost; the queue drained after the load stopped, but slowly (Postgres commits dominate)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Scale state-manager (`--scale state-manager=3`) and measure; then look at what a message costs it (one transaction per message, prefetch 20)                                                                                                                                                          |
| 14  | api-gateway rate limits are per process and per client address                                                                                                                                                               | Each replica allows the full limit, so N replicas allow N times it. Endpoints behind one NAT share a limit (600 reports/min by default). Compose leaves `TRUST_PROXY` unset (port 3000 is published, so a trusted private range would let a client spoof `X-Forwarded-For`): all UI users share nginx's address, so the UI write default is team-sized (600/min), which a client reaching port 3000 directly also gets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Accepted for one gateway. Per-user UI limits: give nginx a fixed address and set `TRUST_PROXY` to it. Scaled out: limit at the load balancer or give `@nestjs/throttler` a shared storage (e.g. Redis); with endpoint auth, per endpoint                                                              |
| 15  | A consumer channel closed by a channel-level error (the connection stays up) is reopened only on the next reconnect                                                                                                          | The service consumes nothing and its readiness answers `503`, but Compose only marks the container unhealthy and restarts nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Force a reconnect when the consumer channel closes while the connection is up                                                                                                                                                                                                                         |

## 13. Points for discussion

Decisions that need the team lead's input, roughly in order of impact. The remaining open
questions, with the assumption implemented for each, are in
[requirements.md § 4](requirements.md#4-open-questions).

1. **Is the event-driven, four-service design the right weight for the expected scale?** If the
   scale is small and fixed, a modular monolith keeping the same reliability rules is simpler to
   run.
2. **Security scope.** Should endpoint authentication, UI login and TLS be part of this work, and
   if so, which mechanism is preferred?
3. **Operational tooling.** Are alerting on parked messages, a replay tool, metrics and tracing
   expected now or later?
4. **Scan requests for unknown endpoints.** Currently accepted and kept until that endpoint
   connects. Should they be refused instead?
5. **Elimination.** Should a failed elimination be retried automatically, and should there be a
   "sent" status between "pending" and the result?
6. **Retroactive detection.** When a hash is added to the list, should earlier reports be checked
   again?
7. **Retention.** How long must scans, threats and completed commands be kept?
8. **Inactivity threshold.** One global setting today. Is a per-endpoint or per-group threshold
   needed?
9. **The synchronous scan request ([ADR-008](adr/0008-synchronous-on-demand-scan-request.md)).** Is
   this exception to the event-driven style acceptable, given that it gives the UI an accurate
   answer?
