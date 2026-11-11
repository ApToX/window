# Window: architecture

Event-driven microservices (design option B). Services publish facts to a RabbitMQ topic exchange
and react to each other's facts. **state-manager is the only writer** of endpoint, scan and threat
data. Clarified requirements and the remaining open questions are in the
[README](../README.md#questions). Why each decision was made, and what it costs, is in
[architecture-decisions.md](architecture-decisions.md).

- [1. System architecture](#1-system-architecture)
- [2. Services](#2-services)
- [3. Flows](#3-flows)
- [4. Messaging topology and delivery guarantees](#4-messaging-topology-and-delivery-guarantees)
- [5. Endpoint state](#5-endpoint-state)
- [6. Data object model](#6-data-object-model)
- [7. Scalability](#7-scalability)

---

## 1. System architecture

### 1.1 Components and connections

Read top to bottom: clients, the edge services they talk to, the message bus, then the core
services with their database schemas. Blue arrows are events through RabbitMQ, labelled with their
routing keys and pointing from publisher to consumer ([4.1](#41-routing-which-queue-receives-which-event)
lists the exact queue bindings). In dev and tests the endpoint devices are
`tools/endpoint-simulator`.

![System architecture: 4 services, every RabbitMQ event, Postgres](architecture.png)

There is one Postgres instance with **one schema per service**. A service never touches another
service's schema, so splitting into separate databases later is a configuration change only.

### 1.2 Event chain

What each service publishes, in the order a scan moves through the system. Every arrow goes
through the `window.events` exchange; [4.1](#41-routing-which-queue-receives-which-event) lists the
exact bindings.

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
  `endpoint.disconnected` and `connections.present` (see [3.4](#34-connections-and-presence)).
- **`scan.received`** also reaches tcp-commander, which closes the `scan` command a report answers
  (see [3.2](#32-on-demand-scan)).
- **`hashes.updated`** goes from hash-analyzer to every hash-analyzer instance when the list changes.

## 2. Services

| Service           | Role                                                                                                                                                         | Owns                                                              | Consumes                                                                                                                                         | Publishes                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **api-gateway**   | Public edge: endpoint REST ingestion and the UI API. Validates input, publishes with confirms, proxies reads and scan requests.                              | –                                                                 | –                                                                                                                                                | `scan.received`                                                                                                                                              |
| **state-manager** | Single writer of endpoints, scans and threats. Records connections and contact. Derives state when it is queried. Serves the read API (sorting, pagination). | `state.endpoints`, `state.scans`, `state.threats`, `state.outbox` | `scan.received`, `scan.requested`, `scan.analyzed`, `elimination.reported`, `endpoint.connected`, `endpoint.disconnected`, `connections.present` | `scan.persisted`, `threats.detected` (transactional outbox)                                                                                                  |
| **hash-analyzer** | Keeps the dynamic known-malicious list (CRUD) and gives verdicts from an in-memory cache.                                                                    | `intel.malicious_hashes`                                          | `scan.persisted`, `hashes.updated` (broadcast)                                                                                                   | `scan.analyzed`, `hashes.updated`                                                                                                                            |
| **tcp-commander** | Holds endpoint TCP connections and announces them. Queues `scan` commands (one open per endpoint), delivers `scan` and `terminate`, relays the answers.      | `commander.commands`, `commander.outbox`                          | `threats.detected`, `scan.received` (closes answered scans)                                                                                      | `endpoint.connected`, `endpoint.disconnected`, `connections.present`, `elimination.reported`, `scan.requested` (outbox), `scan.received` (TCP `scan_result`) |

Shared code lives in `libs/`:

- `@window/contracts` holds the types, routing keys, the queue ↔ routing-key map and the TCP frames.
- `@window/messaging` holds the topology, confirmed publishing, and consumption with retry and parking.
- `@window/database` holds Postgres access, the per-schema migrator and the transactional outbox.

Every service exposes `@nestjs/terminus` health checks under its own HTTP prefix (`/api` on
api-gateway, none on the internal services):

- `GET /health/live`: liveness. Checks no dependency, so a Postgres or RabbitMQ outage never
  restarts the process.
- `GET /health/ready`: readiness, `200` or `503` with terminus' `{status, info, error, details}`
  body. Checks `database` (`SELECT 1`) and `rabbitmq` (bus connected); api-gateway has no database
  and checks only `rabbitmq`. Upstream services are not checked, so one down service does not make
  the gateway unready. Compose health checks use the readiness endpoints.

## 3. Flows

### 3.1 REST scan → analysis → elimination (happy path)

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
  SM->>SM: threats.status = eliminated | failed, the answer counts as contact
```

### 3.2 On-demand scan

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

  UI->>GW: POST /api/endpoints/:uuid/scan
  GW->>TCP: POST /endpoints/:uuid/scan (internal HTTP)
  TCP->>TCP: store a scan command, or reuse the one still open
  TCP-->>GW: 202 {commandId, alreadyPending}
  GW-->>UI: 202 {commandId, alreadyPending}
  TCP->>EP: {"type":"scan", commandId} (now if connected, else on its next hello)

  EP->>GW: POST /api/scan-results {scanId, commandId, hashes, nextExpectedAt}
  GW->>MQ: publish scan.received (confirm)
  GW-->>EP: 202
  MQ->>TCP: scan.received with commandId
  TCP->>TCP: mark the command completed
  Note over MQ: state-manager handles the report as in 3.1, step 5 onwards
```

The request is a synchronous call, so the UI learns whether a scan was already waiting. The
command is stored before 202 is returned; if tcp-commander is down the UI gets an error and the
user can retry, so a request is never silently dropped. An unanswered command is sent again after
60 s and on every reconnect.

### 3.3 Endpoint offline: command delivered on reconnect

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

### 3.4 Connections and presence

An endpoint is active while it holds a TCP connection, even when nothing is sent. tcp-commander
publishes each connection, and treats it as a lease so that a crash cannot leave an endpoint
marked as connected forever.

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
still in flight cannot revive it.

### 3.5 Failure handling: retry, then park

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
  else NonRetryableError, Postgres data error, or attempt > 10
    C-->>MQ: nack(requeue = false)
    MQ->>P: dead-letter (at-least-once)
    Note over P: Waits for an operator, nothing is dropped
  end
```

## 4. Messaging topology and delivery guarantees

### 4.1 Routing: which queue receives which event

Every service publishes to one exchange. Each consuming service has one durable quorum queue,
bound to the routing keys it handles. All instances of a service share that queue (competing
consumers).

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

`hashes.updated` takes a separate path: hash-analyzer publishes it to the `window.broadcast`
exchange, and every hash-analyzer instance has its own exclusive queue there, so all of them
reload the list (not just one).

Within one instance, reloads come from three places: the instance's own change, the broadcast and
the 30 s timer. All of them go through one single-flight `load()`: at most one read of the list
runs, and at most one waits behind it. Reads never overlap, so a read that started before a
change can never finish last and put back a list without the new hash. Requests that arrive during
a read share the one queued read, so a burst of changes costs two reads per instance.

### 4.2 Failure handling: the same pattern for each queue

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

| Risk                                                    | Mitigation                                                                                                                                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Broker restarts                                         | Durable exchanges, **quorum** queues, `persistent` messages.                                                                                                                          |
| Publish lost in flight                                  | **Publisher confirms**. REST returns 202 only after the confirm, and 503 after 5 s without one. TCP sends `ack` to the endpoint only after the confirm.                               |
| Publisher starts before the consumer declares its queue | **Every service declares the whole topology** on start (`SUBSCRIPTIONS` in contracts). Anything still unroutable goes to the alternate exchange, not the void.                        |
| Consumer crashes mid-handler                            | **Manual ack** after the DB commit. An unacked message is redelivered.                                                                                                                |
| Handler keeps failing                                   | Retry queue (5 s TTL, 10 attempts), then the **parking** queue. Dead-lettering uses the `at-least-once` strategy. A quorum `x-delivery-limit` parks crash-looping messages.           |
| DB committed but event not published (dual write)       | **Transactional outbox** in state-manager. A relay publishes with confirms using `FOR UPDATE SKIP LOCKED`.                                                                            |
| Redelivery and duplicates (a cost of at-least-once)     | **Idempotent consumers**: `scanId` and `commandId` primary keys with `ON CONFLICT DO NOTHING`, analysis applied only once (`analyzed_at IS NULL`), status updates that replay safely. |
| Events from parallel consumers arrive out of order      | `last_seen_at` and `last_contact_at` only move forward; the newest report or `hello` sets the endpoint fields, the newest scan `last_scan_id`. `receivedAt` is the ingestion time.    |
| Endpoint offline when a command is issued               | The command is persisted in `commander.commands` and delivered on `hello`. It is resent if unanswered after 60 s or after a reconnect. Repeated scan requests share one open command. |
| Disconnect never reported (crash, broker down)          | Connections are **leases**: `connections.present` extends them every 30 s, and one that is not extended expires after 90 s.                                                           |
| Connection events late or repeated                      | Each carries its `connectionId`. An older `endpoint.connected` is ignored, and a disconnect or presence event applies only to the connection it names.                                |

## 5. Endpoint state

State is **calculated in SQL when queried** from `now`, `connected_until`, `next_expected_at`,
`last_seen_at` and `INACTIVE_AFTER_MS` (default 1 day). It is never stored, so it cannot go stale
and no scheduler is needed. It can still be sorted (by severity) and paginated in the database.

| State        | Rule                                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------------------- |
| **active**   | Connected over TCP (`connected_until > now`), or `now ≤ next_expected_at`.                                          |
| **unstable** | Otherwise, and the last contact was less than `INACTIVE_AFTER_MS` ago. No next expected time yet counts as overdue. |
| **inactive** | Otherwise.                                                                                                          |

**Contact** is any valid, identified communication: a scan report (REST or TCP), a TCP `hello` or
`terminate_result`, and, while connected, each presence announcement; the disconnect time is the
last contact of a connection. Only reports, `hello` and `terminate_result` can carry a next
expected time; when they do not, the previous one is kept.

```mermaid
stateDiagram-v2
  [*] --> Active: first contact (REST report or TCP hello) creates the endpoint
  Active --> Unstable: not connected and past nextExpectedAt (or never gave one)
  Unstable --> Inactive: now − lastSeenAt ≥ INACTIVE_AFTER (1 day, configurable)
  Unstable --> Active: connects over TCP, or reports a future nextExpectedAt
  Inactive --> Active: connects over TCP, or reports a future nextExpectedAt
```

## 6. Data object model

### 6.1 Persistence (one Postgres, a schema per service)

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
    uuid connection_id "latest TCP connection, NULL once closed"
    timestamptz connected_at
    timestamptz connected_until "lease, extended while connected"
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
  }
  THREATS {
    uuid scan_id PK, FK
    text hash PK
    uuid endpoint_uuid FK "denormalised for lookups"
    text status "pending | eliminated | failed"
    timestamptz detected_at
    timestamptz updated_at
  }
```

**Single-table schemas and the outbox.** None of these relate to another table: services refer
to each other's data only by id, inside messages.

```mermaid
erDiagram
  OUTBOX {
    bigserial id PK "state schema"
    uuid message_id
    text routing_key
    jsonb payload
    timestamptz created_at
    timestamptz published_at "NULL until relayed"
  }
  MALICIOUS_HASHES {
    text hash PK "intel schema, lowercase hex"
    text description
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

### 6.2 Messages and API contracts (`libs/contracts`)

**Event payloads**, in the order of the event chain (1.2). Each one carries the ids the next step
needs; `scanId` and `commandId` are what make redelivery harmless.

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

  ScanReceivedEvent --> ScanPersistedEvent : state-manager
  ScanPersistedEvent --> ScanAnalyzedEvent : hash-analyzer
  ScanAnalyzedEvent --> ThreatsDetectedEvent : state-manager
  ThreatsDetectedEvent --> EliminationReportedEvent : tcp-commander
  EliminationReportedEvent *-- EliminationResult
```

The connection events stand apart: tcp-commander tells state-manager which endpoints are connected
(see 3.4).

**HTTP API models**

```mermaid
classDiagram
  direction TB

  class ScanResult {
    <<POST /api/scan-results body>>
    scanId: uuid
    commandId?: uuid
    endpointUuid: uuid
    hashes: string[]
    nextExpectedAt: ISO-8601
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
    description
    createdAt
  }

  Page~T~ o-- EndpointSummary : items
  Page~T~ o-- MaliciousHash : items
  Page~T~ o-- Threat : items
  EndpointSummary ..> Threat : threatsCount, details on click
```

The gateway turns a `ScanResult` into a `ScanReceivedEvent` by adding `receivedAt` and
`communicationType`. `scanId` is required, so a retried report is counted once.

TCP frames (newline-delimited JSON; types in `libs/contracts/src/tcp.ts`):

| Direction         | Frame                                                                                                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| endpoint → Window | `hello {endpointUuid, nextExpectedAt?}` (always first)                                                                                                                              |
| Window → endpoint | `welcome`, `scan {commandId}`, `terminate {commandId, scanId, hashes}`                                                                                                              |
| endpoint → Window | `terminate_result {commandId, scanId, results, nextExpectedAt?}`; `scan_result {commandId?, scanId, hashes, nextExpectedAt}` is accepted, but scans are normally answered over REST |
| Window → endpoint | `ack {ref}` (durably queued) · `error {ref?, message}` (resend later)                                                                                                               |

## 7. Scalability

| Component         | Horizontally scalable?                                    | How                                                                                                                                                                                                                                                                                                                                                                             | Limits and drawbacks                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **api-gateway**   | ✅ Yes                                                    | Stateless. Run N replicas behind an HTTP load balancer.                                                                                                                                                                                                                                                                                                                         | None of note. Each replica holds one AMQP connection.                                                                                                                                                                                                                                                                                                                                                                 |
| **hash-analyzer** | ✅ Yes                                                    | Competing consumers on `window.hash-analyzer`. Each replica caches the list and reloads it on the `hashes.updated` broadcast (one exclusive queue per replica), plus a 30 s timer.                                                                                                                                                                                              | **Brief staleness**: a replica may use the old list for milliseconds, or up to 30 s if a broadcast is lost. **Memory**: every replica holds the whole list, about 105 MB per million SHA-256 hashes. That's fine for a few million. Beyond that, use a Bloom filter in front of an indexed DB lookup, or shard by hash prefix (adds a routing hop).                                                                   |
| **state-manager** | ✅ Consumers yes; the database is the ceiling             | Competing consumers. Correctness under concurrency comes from the database (upserts, `ON CONFLICT`, guarded updates), not from ordering. Several outbox relays can run at once thanks to `FOR UPDATE SKIP LOCKED`.                                                                                                                                                              | **Single Postgres primary** carries all writes and the read API. Next steps: read replicas for `GET /endpoints`; time-partition `scans` and `threats`; a materialised state column with a sweeper if sorting by state becomes too slow; keyset instead of offset pagination for deep pages. Events can be applied in any order across replicas; the guards handle it, but they cost an extra condition per write.     |
| **tcp-commander** | ⚠️ Yes, with caveats: it is the only **stateful** service | Each replica holds some sockets; put an **L4 (TCP) load balancer** in front. Commands are stored in Postgres, not in memory. The replica that consumes a command delivers it at once only if it holds the socket. Otherwise the replica that does picks it up on its **sweep** (every 5 s), or on the endpoint's next `hello`. Each replica announces only its own connections. | **Delivery latency** of up to the sweep interval when the command lands on another replica. **DB polling** cost grows with connected endpoints × replicas. **Rebalancing**: a replica restart drops its sockets; endpoints reconnect (with backoff) to another replica. A replica that **crashes** leaves its endpoints shown as connected until their lease runs out (90 s). Better options are in the next section. |
| **RabbitMQ**      | ✅ Cluster                                                | Quorum queues are already used, so a 3-node cluster replicates every queue with no code change.                                                                                                                                                                                                                                                                                 | Quorum queues cost more disk and network than classic queues. Ordering is per queue only, which the consumers don't rely on.                                                                                                                                                                                                                                                                                          |
| **Postgres**      | ⚠️ Vertically, plus HA                                    | Primary with replicas (e.g. Patroni). Schemas per service allow one database per service later.                                                                                                                                                                                                                                                                                 | Write throughput is bounded by one primary per database.                                                                                                                                                                                                                                                                                                                                                              |
| **web**           | ✅ Yes                                                    | Static files behind nginx or a CDN.                                                                                                                                                                                                                                                                                                                                             | –                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Making tcp-commander delivery instant across replicas

| Option                                                                                                                                                    | Gain                                                          | Drawbacks                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Postgres `LISTEN/NOTIFY`** on command insert. Each replica listens and delivers if it holds the socket.                                                 | Delivery in milliseconds, little code, no new infrastructure. | Needs a dedicated connection per replica. A NOTIFY is lost if a replica is down, so the sweep stays as a fallback.                                                    |
| **Per-replica routing queues**: a replica registers `endpointUuid → replicaId` on `hello`, and commands are routed to `window.tcp-commander.<replicaId>`. | Push delivery and no polling.                                 | Needs a registry (DB table or cache) with TTL and cleanup. Messages for a replica that died must be re-routed. More moving parts and more failure modes.              |
| **Consistent hashing** of `endpointUuid` to a replica, both in the TCP load balancer (endpoint lands on its owner) and in the command routing.            | Deterministic ownership, no registry.                         | Scaling out or in moves ownership and forces reconnects. Needs an LB that can hash on an application-level id, which plain L4 can't (the id is in the `hello` frame). |
