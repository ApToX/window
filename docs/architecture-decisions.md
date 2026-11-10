# Window: architecture decisions

|                  |                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Purpose**      | Explain the chosen architecture, why it was chosen, and what it costs, as a basis for review with the team lead                                   |
| **Status**       | Draft for review                                                                                                                                  |
| **Author**       | Amit Binenfeld                                                                                                                                    |
| **Last updated** | 2026-11-10                                                                                                                                        |
| **Related**      | [architecture.md](architecture.md) (diagrams, flows, data model, scalability) · [README](../README.md) (setup, API, clarified and open questions) |

This document is written to be read without the diagrams. Where a picture helps, it points to the
relevant section of [architecture.md](architecture.md).

## Contents

- [1. Summary](#1-summary)
- [2. What drives the design](#2-what-drives-the-design)
- [3. The architecture in brief](#3-the-architecture-in-brief)
- [4. Key decisions](#4-key-decisions)
- [5. Alternatives considered](#5-alternatives-considered)
- [6. Overall assessment](#6-overall-assessment)
- [7. Known limitations and risks](#7-known-limitations-and-risks)
- [8. Points for discussion](#8-points-for-discussion)
- [9. Glossary](#9-glossary)

---

## 1. Summary

Window is built as four NestJS services that communicate mainly through events on RabbitMQ, a
React UI, and one Postgres instance in which each service has its own schema.

- **api-gateway** is the public HTTP edge for endpoint devices and the UI.
- **state-manager** is the only service that writes endpoint, scan and threat data, and it serves
  the endpoint list.
- **hash-analyzer** owns the list of known malicious hashes and decides which reported hashes are
  malicious.
- **tcp-commander** holds the TCP connections to endpoint devices and delivers `scan` and
  `terminate` commands.

Each service publishes facts ("a scan was received", "threats were detected") and reacts to the
facts of others. No service calls another to get work done, with one deliberate exception: a scan
requested from the UI is a direct HTTP call to tcp-commander so that the user gets an immediate,
accurate answer.

The requirement that drove most decisions is **"messages must not be lost, even in the event of
error"**. It is met by combining durable queues, publisher confirms, manual acknowledgement after
the database commit, a retry-then-park policy for failing messages, a transactional outbox, and
idempotent handlers. The price is more moving parts and eventual consistency between services.

## 2. What drives the design

### 2.1 Requirements from the task

| Requirement                                                                                            | Effect on the design                                                     |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Microservices, each with its own role                                                                  | Services split by responsibility, each owning its data                   |
| Node.js/NestJS, React, a relational or document database, RabbitMQ                                     | NestJS services, React UI, Postgres, RabbitMQ as the only message broker |
| Scan results arrive over REST, and over TCP in answer to a `scan` command                              | Two entry points (gateway and tcp-commander) that produce the same event |
| Endpoints identify themselves with their own UUID; each message carries the next expected contact time | The endpoint UUID is the primary key; state is derived from timestamps   |
| Active / unstable / inactive state, with a configurable inactivity period                              | State computed from timestamps, not stored                               |
| A dynamic list of malicious hashes                                                                     | A service that owns the list, with create and delete over REST           |
| `terminate` over TCP for every malicious file found                                                    | Commands stored durably until the endpoint answers                       |
| A UI table with sorting and pagination                                                                 | Sorting and pagination done in SQL, including by state                   |
| Messages must not be lost                                                                              | At-least-once delivery end to end, with idempotent consumers             |
| Unit and integration tests, Docker files, a test client                                                | Three test levels, Docker Compose, an endpoint simulator                 |

### 2.2 Clarifications that shaped it

These came from the questions asked during the task (full list in the
[README](../README.md#clarified)):

- Every endpoint uses both channels: TCP carries commands, REST carries the answers.
- The endpoint opens the TCP connection, and an endpoint that is connected counts as active even
  when it sends nothing.
- An endpoint may first appear over TCP, before it has ever reported a next expected time.
- The threats count refers to the last report only.
- Inactive endpoints stay in the list.
- The clocks of endpoints and of Window's instances are assumed to be NTP-synced. All timestamps
  are stored and exchanged in UTC (ISO-8601). The UI shows them in the viewer's local time.

### 2.3 Assumed quality goals

The task does not state a scale. The design assumes that the number of endpoints and reports can
grow, so each part should be able to scale out, and that a lost detection or a lost `terminate`
is worse than a delayed one.

## 3. The architecture in brief

### 3.1 A scheduled report, end to end

An endpoint posts its scan result to the gateway. The gateway checks the input, publishes a
`scan.received` event and answers `202 Accepted` only after RabbitMQ confirms it has stored the
message. If the broker does not confirm within five seconds, the gateway answers `503` and the
endpoint retries with the same scan id.

state-manager stores the scan and updates the endpoint, then announces `scan.persisted`.
hash-analyzer compares the hashes with its in-memory copy of the malicious list and announces
`scan.analyzed`. state-manager stores the threats it contains and announces `threats.detected`.
tcp-commander stores a `terminate` command and sends it to the endpoint, now if it is connected or
when it next connects. The endpoint answers with the result per file, tcp-commander announces
`elimination.reported`, and state-manager records each file as eliminated or failed.

(Sequence diagram: [architecture.md § 3.1](architecture.md#31-rest-scan--analysis--elimination-happy-path).)

### 3.2 An on-demand scan

The user clicks "scan" in the UI. The gateway asks tcp-commander, over internal HTTP, to queue a
`scan` command. tcp-commander keeps at most one open scan per endpoint: a second request returns
the scan already waiting. It sends the command over TCP now or when the endpoint connects. The
endpoint answers over REST, naming the command it answers, and from there the report follows the
same path as a scheduled one. When tcp-commander sees that report, it closes the command.

(Sequence diagram: [architecture.md § 3.2](architecture.md#32-on-demand-scan).)

### 3.3 Connections and state

When an endpoint connects and identifies itself, tcp-commander announces the connection. Every 30
seconds it repeats the list of endpoints still connected, and on disconnect it announces that too.
state-manager records each connection as a lease that ends 90 seconds after the last announcement,
so if tcp-commander crashes and never reports the disconnect, its endpoints stop counting as
connected on their own.

An endpoint's state is computed whenever the list is read: **active** while it is connected or
before its next expected time; otherwise **unstable** until a day (configurable) has passed since
its last contact; then **inactive**.

(Diagrams: [architecture.md § 3.4](architecture.md#34-connections-and-presence) and
[§ 5](architecture.md#5-endpoint-state).)

## 4. Key decisions

Each decision states what was chosen, why, and what it costs.

### D1. Services communicate through events (choreography), not direct calls

**Decision.** Services publish facts to a RabbitMQ topic exchange. Each service has its own durable
queue, bound to the facts it cares about. No central component directs the flow.

**Why.** The task requires that messages are not lost even when something fails. A queue between
every two steps means a service that is down or slow delays the work but does not lose it: the work
waits in its queue. It also keeps services independent: a new consumer (for example, an alerting
service) can subscribe to `threats.detected` without changing any existing service.

**Pros**

- A failure in one service does not fail the others; work waits in the queue until it recovers.
- Natural load levelling: a burst of reports queues up instead of overloading the database.
- Each service scales out by adding consumers on the same queue.
- Adding behaviour means adding a subscriber, not editing a caller.

**Cons**

- The overall flow is not visible in any one place; it has to be documented (which is why
  [architecture.md](architecture.md) exists) or traced.
- Eventual consistency: right after a report, the UI may not yet show its threats.
- Debugging needs correlation ids and good logging across services.
- At-least-once delivery means every handler must tolerate duplicates (see D4).

### D2. Four services, split by responsibility

**Decision.** api-gateway (edge), state-manager (endpoint data), hash-analyzer (threat
intelligence), tcp-commander (TCP connections and commands).

**Why.** Each service has one reason to change and a different scaling profile:

- The gateway is stateless and faces the internet.
- state-manager is bound by the database.
- hash-analyzer is bound by memory and CPU.
- tcp-commander holds long-lived sockets, which makes it the only stateful service.

Keeping the stateful part small and separate limits where scaling is hard.

**Pros**

- Each service can be deployed, scaled and reasoned about on its own.
- The awkward part (sockets) is isolated; everything else scales freely.
- The boundaries follow the task's own sections (reception, state, analysis, elimination).

**Cons**

- Four deployables, four sets of configuration and health checks, for a system that could run as
  one process at small scale.
- Changes that cross boundaries (for example, a new field in a report) touch several services
  and the shared contracts.

### D3. state-manager is the only writer of endpoint, scan and threat data

**Decision.** Reports from both channels, connection events and elimination results all go to
state-manager, which alone writes the `state` schema. Other services refer to this data only by
id, inside messages.

**Why.** Endpoint state depends on several inputs (reports, connections, elimination answers). If
several services wrote it, they would race and the rules would be spread across the codebase.
One writer keeps the rules in one place.

**Pros**

- One place enforces the business rules for state, threats and contact.
- Concurrency is handled once, in SQL (upserts and guarded updates).
- The read API for the UI comes from the same data, so no extra synchronisation is needed.

**Cons**

- state-manager and its database are the throughput ceiling for writes.
- Other services cannot read endpoint data directly; they must rely on what events carry.

### D4. At-least-once delivery with idempotent handlers

**Decision.** Every step is designed so a message may arrive more than once, but never zero times:

- Exchanges are durable, queues are replicated (quorum queues) and messages are persistent.
- Publishers wait for the broker's confirmation. REST answers 202 only after it, and TCP
  acknowledges a frame only after it.
- Consumers acknowledge only after their database transaction commits.
- A failing message is retried 10 times, 5 seconds apart, then moved to a parking queue for an
  operator. It is never discarded.
- state-manager writes its outgoing events in the same transaction as its data (transactional
  outbox), and a relay publishes them afterwards.
- Every handler is idempotent: scan ids and command ids are primary keys, analysis is applied
  once, and timestamps only move forward.
- `scanId` is required on every report, so a retried report is counted once.

**Why.** Exactly-once delivery across a broker and a database is not available in practice. The
standard way to meet "no message is lost" is at-least-once delivery plus handlers that make
duplicates harmless.

**Pros**

- Meets the "no message is lost" requirement at every hop, including crashes between steps.
- Failures are visible: parked messages wait for an operator instead of vanishing.
- Retries are automatic for temporary failures such as a database restart.

**Cons**

- More machinery: retry and parking queues, an outbox table and relay, idempotency checks.
- Endpoints must also de-duplicate: a `terminate` can be delivered twice, identified by the same
  command id.
- Parked messages need monitoring and a way to replay them, which is not built yet.
- Ordering is not guaranteed, so updates must be written to be order-independent.

### D5. One Postgres instance, one schema per service

**Decision.** A single Postgres server holds three schemas: `state`, `intel` and `commander`. A
service touches only its own schema, through its own migrations.

**Why.** It keeps the data ownership of separate databases while needing to run and back up only
one server. Moving a schema to its own server later changes only a connection string.

**Pros**

- Clear ownership with simple operations.
- Relational guarantees (transactions, unique constraints) do the heavy lifting for idempotency and
  for "one open scan per endpoint".
- Sorting and pagination of the endpoint list, including by state, run in the database.

**Cons**

- One server is a shared point of failure and a shared performance budget; a heavy query in one
  service affects the others.
- The separation relies on discipline (each service uses only its own schema), not on separate
  credentials. Per-service database users would enforce it.

### D6. Endpoint state is computed when it is read, never stored

**Decision.** The state is a SQL expression over the current time, the connection lease, the next
expected time, the last contact time and the inactivity setting.

**Why.** A stored state would need a scheduler to move endpoints from active to unstable to
inactive as time passes. That scheduler could fall behind or fail. A computed state is always
correct at the moment of reading and needs no background job.

**Pros**

- The state is always correct, and there is no scheduler to run or monitor.
- Changing the inactivity setting applies at once to every endpoint.
- It still sorts and paginates in the database.

**Cons**

- Sorting by state computes the expression for every row and cannot use a simple index. At very
  large scale this would need a stored column kept up to date by a sweeper (noted as a next step).
- There is no history of state changes and no event when an endpoint becomes inactive. Alerting on
  that would need a sweeper too.

### D7. Commands are stored until the endpoint answers

**Decision.** tcp-commander saves each `scan` and `terminate` command in its database before
acknowledging the message that caused it. It sends open commands when an endpoint connects, again
if there is no answer after 60 seconds, and marks them complete only when the endpoint answers.
There is at most one open `scan` per endpoint.

**Why.** Endpoints are often offline. A command must survive both the endpoint being away and
tcp-commander restarting.

**Pros**

- No command is lost because the endpoint was offline or the service restarted.
- Repeated scan requests do not pile up; the UI is told a scan is already waiting.
- Any tcp-commander instance can deliver a command, because commands are not kept in memory.

**Cons**

- Delivery is at least once, so endpoints must ignore a command id they have already handled.
- With several tcp-commander instances, a command may wait up to 5 seconds for the instance that
  holds the socket to pick it up (the instances poll every 5 seconds).
- Commands do not expire. A `terminate` for a file that has already been removed is still sent.

### D8. TCP connections are tracked as leases

**Decision.** tcp-commander announces each connection with an end time 90 seconds ahead and
extends it every 30 seconds while the connection is open. state-manager treats an endpoint as
connected only while its lease has not ended.

**Why.** "Connected means active" is a clarified requirement. If connections were simply marked
on connect and cleared on disconnect, a crash of tcp-commander would leave endpoints marked active
forever, because no disconnect would ever be announced.

**Pros**

- Correct after crashes: the state corrects itself within 90 seconds.
- Each event names its connection, so late or repeated events cannot revive an old connection.

**Cons**

- A steady stream of presence messages (one batch per instance every 30 seconds).
- Up to 90 seconds during which a crashed instance's endpoints still show as connected.

### D9. On-demand scan requests are a synchronous call

**Decision.** Unlike everything else, the UI's scan request goes from the gateway to
tcp-commander over internal HTTP. tcp-commander stores the command and answers with its id and
whether one was already waiting.

**Why.** The user needs to know at once whether the scan was sent, queued, or already waiting.
Publishing an event would only tell the UI "the request was accepted", not what happened to it.
Because the command is stored before the answer is sent, nothing is lost: if tcp-commander is
down, the user sees an error and can retry.

**Pros**

- The UI shows the real outcome: "scan sent", "queued until it connects" or "already waiting".
- Simpler than a request/response pattern over the broker.

**Cons**

- The gateway now depends on tcp-commander being up for this one action.
- It is an exception to the event-driven style, which reviewers must know about.

### D10. The malicious list is cached in memory in every hash-analyzer instance

**Decision.** Each instance loads the whole list into memory and checks hashes against it. When
the list changes, a broadcast tells every instance to reload. A 30-second timer reloads it anyway
in case a broadcast is missed.

**Why.** Every report has to be checked against the list, so the check must be fast. A lookup
in memory avoids a database round trip per hash.

**How reloads stay consistent.** A reload can be triggered by the instance's own change, by a
broadcast, or by the timer, and these can come at the same time. If two reads ran at once, the
one that started first, before a hash was added, could finish last and replace the newer list.
The instance would then report that hash as clean until the next reload, without any error. So
reloads are single-flight: at most one read runs and at most one waits behind it. Every caller
is answered by a read that started after it asked, which means the instance that made a change
always uses it before the API responds. A burst of changes costs two reads per instance, and only
one copy of the rows is in memory at a time.

**Pros**

- Very fast verdicts, with no database load per report.
- Instances scale out freely; each holds its own copy.

**Cons**

- After a change, an instance may use the old list briefly (milliseconds normally, up to 30
  seconds if a broadcast is missed).
- Every instance holds the whole list: about 105 MB of heap per million SHA-256 hashes. A whole
  container measured more: in the stress test (`npm run stress`, 1M hashes, three instances on
  Docker Desktop), each used about 400–600 MB after a reload and up to 1.3 GB during a burst of
  changes. Beyond a few million hashes, a Bloom filter in front of a database lookup, or sharding
  by hash prefix, would be needed.
- Single-flight reloads do not reduce the work for a single change. Each change is still a full
  read of the list on every instance; the instance that made it reads twice (once for its own
  change, once for its own broadcast); and the timer re-reads the whole list every 30 s even when
  nothing changed. With 1M hashes this is the limit the stress test hit first: an add or delete
  waits for a full reload, longer than api-gateway's 10 s timeout. Measurements and options are
  in § 7, item 12; no option is chosen yet.
- A report analysed before a hash was added is not re-checked later.

### D11. One gateway for endpoints and the UI

**Decision.** api-gateway receives endpoint reports and also serves the UI's API, which it
forwards to the internal read APIs of the other services.

**Why.** It gives one public entry point, so validation, CORS and (later) authentication are
handled in one place, and internal services are not exposed.

**Pros**

- One public surface to secure and monitor.
- Internal services can change their APIs without the UI noticing.

**Cons**

- Endpoint traffic and UI traffic share one service. At large scale they may need separate
  gateways, so that a burst of reports cannot slow the UI.
- An extra network hop for UI reads.

### D12. A monorepo with shared contracts

**Decision.** All services, the UI, shared libraries, the simulator and the end-to-end tests live
in one repository. Event types, routing keys, queue bindings and TCP frames are defined once in a
shared contracts library.

**Why.** Producers and consumers are type-checked against the same definitions, so a mismatched
event is a compile error instead of a production incident.

**Pros**

- Contract changes are made and reviewed in one place, and the compiler finds every affected
  service.
- One set of tooling: build, lint, formatting and tests.

**Cons**

- Services are coupled at build time through the contracts library. Deploying them independently
  needs care when a contract changes: add fields first, remove them later.
- The repository grows with every service.

## 5. Alternatives considered

| Alternative                                                                                                 | Why it was not chosen                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Synchronous services** (the gateway calls state-manager, which calls hash-analyzer, and so on, over HTTP) | Easier to follow, but a failure or slowdown at any step fails the whole request. Meeting "no message is lost" would need retries and storage at every caller. That rebuilds a queue badly.                                       |
| **A central orchestrator** (one service drives each scan through its steps)                                 | Makes the flow visible in one place, but the orchestrator becomes a bottleneck and a single point of failure, and it needs its own durable state per scan. It would be worth reconsidering if flows became long and conditional. |
| **A modular monolith** (one deployable with internal modules)                                               | Simpler to run and debug, and enough at small scale. Not chosen because the task asks for microservices, and because tcp-commander's sockets and hash-analyzer's memory scale differently from the rest.                         |
| **A separate database server per service**                                                                  | Stronger isolation, but more to run for no functional gain at this stage. The schema-per-service layout allows this later without code changes.                                                                                  |
| **Stored endpoint state updated by a scheduler**                                                            | Faster sorting at very large scale, but adds a job that can fall behind and must be monitored. Kept as a later optimisation (D6).                                                                                                |
| **Commands sent straight from the broker, without storing them**                                            | Simpler, but a command for an offline endpoint would have to sit in a queue indefinitely or be dropped. Storing it is clearer and allows "one open scan per endpoint".                                                           |
| **MongoDB**                                                                                                 | Allowed by the task, but the design relies on transactions, unique constraints and server-side sorting by a computed expression. Postgres provides these directly.                                                               |

## 6. Overall assessment

| Area                | Strengths                                                                                                                       | Weaknesses                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| **Reliability**     | No message is lost at any hop; failures wait in queues or parking instead of being dropped; state corrects itself after crashes | Parked messages need an operator, and there is no replay tool or alerting yet                                                              |
| **Scalability**     | Every service except tcp-commander scales out freely; the broker smooths bursts                                                 | A single Postgres primary is the write ceiling; tcp-commander needs an L4 load balancer and delivers with up to 5 s delay across instances |
| **Correctness**     | Single writer, idempotent handlers, state computed at read time                                                                 | Eventual consistency: the UI can lag a report by a moment                                                                                  |
| **Maintainability** | Clear boundaries, shared typed contracts, three levels of tests (157 tests, including Playwright end-to-end)                    | More code and infrastructure than a monolith; the flow spans several services                                                              |
| **Operations**      | Docker Compose for the whole stack; health checks; one database server                                                          | Four services plus RabbitMQ and Postgres to monitor; no metrics, tracing or alerting yet                                                   |
| **Security**        | One public entry point                                                                                                          | No authentication of endpoints or users and no TLS (open question)                                                                         |

In short, the design trades simplicity for reliability and room to grow. For the stated
requirement that messages must not be lost, that trade is justified. If the expected scale turned
out to be small and fixed, a modular monolith with the same outbox and idempotency rules would be
a reasonable simplification.

## 7. Known limitations and risks

| #   | Limitation or risk                                                                                                                                                                                                                   | Impact                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Mitigation or next step                                                                                                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | No authentication or TLS for endpoints, users or internal traffic                                                                                                                                                                    | Anyone who can reach the gateway can submit reports or change the malicious list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Decide scope (see § 8); typical options are mutual TLS or per-endpoint tokens for devices, and SSO for the UI                                                                                                                                                                                                           |
| 2   | Parked messages have no alerting or replay                                                                                                                                                                                           | A message that fails ten times waits silently                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Alert on parking queue depth; add a replay command                                                                                                                                                                                                                                                                      |
| 3   | No metrics or distributed tracing                                                                                                                                                                                                    | Slow or stuck flows are hard to diagnose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Add OpenTelemetry tracing across HTTP and AMQP, and queue depth metrics                                                                                                                                                                                                                                                 |
| 4   | Single Postgres primary                                                                                                                                                                                                              | Shared failure point and write ceiling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Replication with automatic failover; read replicas for the UI; partition `scans` and `threats` by time                                                                                                                                                                                                                  |
| 5   | tcp-commander delivery across instances is polled                                                                                                                                                                                    | Up to 5 s delay for a command                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Postgres `LISTEN/NOTIFY`, or routing per instance ([architecture.md § 7](architecture.md#making-tcp-commander-delivery-instant-across-replicas))                                                                                                                                                                        |
| 6   | Endpoint and server clocks may differ                                                                                                                                                                                                | "Next expected" is the endpoint's time, while "last seen" is Window's, so an endpoint may look unstable early or late                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Accepted: clocks are assumed NTP-synced (§ 2.2). If skew shows up, agree on a tolerance, or have endpoints send an interval instead of a time                                                                                                                                                                           |
| 7   | Endpoints must de-duplicate commands                                                                                                                                                                                                 | A repeated `terminate` could be applied twice by a naive client                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Part of the endpoint contract: commands are idempotent by command id                                                                                                                                                                                                                                                    |
| 8   | Data is kept indefinitely                                                                                                                                                                                                            | Database growth                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Agree a retention policy; partition and drop old data                                                                                                                                                                                                                                                                   |
| 9   | Hashes added later do not re-check past reports                                                                                                                                                                                      | A file reported before it was known to be malicious is not flagged retroactively                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Decide whether retroactive matching is needed (see § 8)                                                                                                                                                                                                                                                                 |
| 10  | `endpoint.connected` events from different tcp-commander instances are ordered by their own clocks                                                                                                                                   | If an endpoint reconnects to an instance whose clock is behind by more than the reconnect gap, the new connection is ignored and the endpoint looks disconnected until it reconnects                                                                                                                                                                                                                                                                                                                                                                                                                          | Accepted: clocks are assumed NTP-synced (§ 2.2). If it ever shows up, order connections by a per-endpoint sequence number instead of a timestamp                                                                                                                                                                        |
| 11  | state-manager nudges the outbox relay after clean reports and clean verdicts, which write no outbox rows                                                                                                                             | No effect on correctness. Under heavy, mostly clean traffic the relay runs empty passes back to back, holding 1 of 10 pooled connections                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Have `recordScan` and `recordVerdicts` return whether they wrote outbox rows (two lines plus their tests)                                                                                                                                                                                                               |
| 12  | Single-flight reloads do not reduce the work for a single change: each change is a full read of the malicious list on every hash-analyzer instance, the changing instance reads twice, and the 30 s timer re-reads an unchanged list | Negligible with a small list. Measured with 1M hashes (`npm run stress`, three instances on Docker Desktop): a read takes 5–9 s, and building the Set blocks the instance's event loop for 2–3 s at rest and up to 11 s during a burst, so verdicts and HTTP pause. A container peaks at about 1.3 GB. An add or delete waits for a full reload, so it outlasts api-gateway's 10 s timeout: about 90% of 1,000 concurrent adds and all deletes got 502 although they committed. Verdicts stayed correct and no message was lost. Single-flight kept it to about 50 reads per instance for those 1,000 changes | No decision yet. Options: a version number checked before each read, which makes the timer nearly free; the version in the broadcast, so an instance skips a version it already has; answering an add or delete once it commits, without waiting for the reload; a bulk endpoint for imports; an incremental change log |

## 8. Points for discussion

Decisions that need the team lead's input, roughly in order of impact:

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
9. **The synchronous scan request (D9).** Is this exception to the event-driven style
   acceptable, given that it gives the UI an accurate answer?

The remaining open questions, with the assumption implemented for each, are in the
[README](../README.md#open).

## 9. Glossary

| Term                       | Meaning                                                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| **At-least-once delivery** | Every message is delivered one or more times, never zero; duplicates are possible                                                 |
| **Choreography**           | Services react to each other's events, with no central coordinator                                                                |
| **Contact**                | Any valid, identified communication from an endpoint: a report, a TCP `hello` or `terminate_result`, or presence while connected  |
| **Idempotent**             | Handling the same message twice has the same effect as handling it once                                                           |
| **Lease**                  | A claim that is valid until a set time unless it is renewed; used for TCP connections                                             |
| **Parking queue**          | Where a message goes after it has failed too often, to wait for an operator                                                       |
| **Publisher confirm**      | RabbitMQ's acknowledgement to a publisher that it has stored a message                                                            |
| **Quorum queue**           | A RabbitMQ queue replicated across cluster nodes                                                                                  |
| **Single writer**          | Only one service may write a given set of data                                                                                    |
| **Transactional outbox**   | Writing outgoing events to a table in the same transaction as the data, and publishing them afterwards, so the two cannot diverge |
