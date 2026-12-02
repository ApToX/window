# tcp-commander

Holds the long-lived TCP connections that endpoint devices open to Window. It publishes those
connections as leases, so state-manager can show connected endpoints as active. It stores `scan`
and `terminate` commands until the endpoint answers, delivers them over TCP, and relays the answers
to RabbitMQ. It is the only **stateful** service: its sockets live in one process.

System-wide design: [docs/architecture.md](../../docs/architecture.md) (§ 5.2–5.4, § 10) ·
reasoning: [ADR-006](../../docs/adr/0006-tcp-connections-as-leases.md),
[ADR-007](../../docs/adr/0007-commands-persisted-until-answered.md),
[ADR-008](../../docs/adr/0008-synchronous-on-demand-scan-request.md).

## Run

From the repository root:

| Goal | Command |
| --- | --- |
| Whole stack in Docker | `docker compose up --build` (TCP on `localhost:4000`) |
| Only this service on the host, watch mode | `npm run infra:up`, then `npm run dev -w services/tcp-commander` |
| Production build | `npm run build -w services/tcp-commander`, then `npm start -w services/tcp-commander` |
| Docker image | `docker build --build-arg SERVICE=tcp-commander .` |
| Connect test endpoints | `npm run simulate`, or `docker compose --profile simulator up endpoint-simulator` |

On the host, set `RABBITMQ_URL=amqp://window:window@localhost:5672`. The default URL logs in as
`guest`, and the Compose broker has no such user.

The TCP port opens only after the RabbitMQ bus has started. Nest runs `onApplicationBootstrap` in
the deepest module first, so an endpoint can never report before Window can publish.

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3003` | Internal HTTP port (health, scan requests) |
| `TCP_PORT` | `4000` | Port endpoints connect to |
| `DATABASE_URL` | `postgres://window:window@localhost:5432/window` | Postgres |
| `RABBITMQ_URL` | `amqp://localhost:5672` | Broker |
| `TCP_HELLO_TIMEOUT_MS` | `10000` | A connection that has not said `hello` by then is closed |
| `TCP_IDLE_TIMEOUT_MS` | `0` (off) | A connection that sends and receives nothing for this long is closed. Off by default: the protocol has no heartbeat, so a healthy endpoint can be silent for hours; TCP keep-alive already closes connections to dead devices |
| `TCP_STALL_TIMEOUT_MS` | `30000` | A write the device does not take within this time closes the connection: it catches a device that stopped reading. Waiting on Postgres or RabbitMQ does not count. A very slow link (under ~45 KB/s for a 10,000-hash `terminate`) needs a higher value |
| `TCP_MAX_CONNECTIONS` | `10000` | Open connections (with or without `hello`) above which new ones are refused |
| `COMMAND_SWEEP_INTERVAL_MS` | `5000` | How often open commands of connected endpoints are re-checked |
| `COMMAND_RESEND_AFTER_MS` | `60000` | A sent, unanswered command is sent again after this |
| `PRESENCE_INTERVAL_MS` | `30000` | How often held connections are announced (`connections.present`); must be shorter than `PRESENCE_LEASE_MS` (checked at boot) |
| `PRESENCE_LEASE_MS` | `90000` | How long a connection counts as open after an announcement |
| `MAX_FRAME_BYTES` | `2097152` | Longest accepted frame; a longer one closes the connection |

## TCP protocol

Newline-delimited JSON, one object per line. The endpoint dials in, so it can sit behind NAT, and
sends `hello` first. The frame types and the zod schema of endpoint frames (`endpointFrameSchema`)
live in `libs/contracts/src/tcp.ts`; framing and parsing live in
`src/connections/endpoint-protocol.ts`.

| Direction | Frame | Notes |
| --- | --- | --- |
| endpoint → Window | `{"type":"hello","endpointUuid","nextExpectedAt?"}` | Must be first and only once. In every frame, a `nextExpectedAt` more than 30 days ahead is clamped to 30 days |
| Window → endpoint | `{"type":"welcome"}` | After `endpoint.connected` is confirmed by the broker |
| Window → endpoint | `{"type":"scan","commandId"}` | Answer over REST: `POST /api/scan-results` with this `commandId` |
| Window → endpoint | `{"type":"terminate","commandId","scanId","hashes"}` | Answer with `terminate_result` |
| endpoint → Window | `{"type":"terminate_result","commandId","scanId","results":[{hash,status}],"nextExpectedAt?"}` | `status` is `eliminated` or `failed` |
| endpoint → Window | `{"type":"scan_result","commandId?","scanId","hashes","nextExpectedAt"}` | Accepted, but scans are normally answered over REST |
| Window → endpoint | `{"type":"ack","ref"}` | Durably queued (broker confirmed); the endpoint may forget it |
| Window → endpoint | `{"type":"error","ref?","message"}` | Not accepted; send it again later |

Delivery is at least once, so **endpoints must de-duplicate commands by `commandId`**.

## Internal API

Called by api-gateway only.

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/endpoints/:uuid/scan` | Stores a `scan` command, or returns the open one → `202 {commandId, alreadyPending}`. Also works for an endpoint that is offline or has never been seen |
| `GET` | `/health/live` | Liveness (terminus); checks no dependency |
| `GET` | `/health/ready` | Readiness (terminus): `503` while Postgres or RabbitMQ is unreachable or the RabbitMQ consumer channel is closed; the Compose health check uses it |

## Messaging

Queue `window.tcp-commander` (quorum), shared by all instances.

| Consumes | Effect |
| --- | --- |
| `threats.detected` | Store a `terminate` command (id = the event's `commandId`), deliver it now if this instance holds the socket |
| `scan.received` | When it carries a `commandId`, close that `scan` command (the REST answer) |

| Publishes (with confirm) | When | Message id |
| --- | --- | --- |
| `endpoint.connected` | On `hello`, with `connectedUntil = now + lease`. If it cannot be published, the endpoint gets an `error` frame and the connection is closed | `connected:<connectionId>` |
| `endpoint.disconnected` | On close (best effort; the lease covers a lost one) | `disconnected:<connectionId>` |
| `connections.present` | Every `PRESENCE_INTERVAL_MS`, listing the connections this instance holds | random |
| `elimination.reported` | On `terminate_result`, before `ack` | `eliminated:<commandId>` |
| `scan.requested` | When a new `scan` command is stored (transactional outbox, not a direct publish) | the `commandId` |
| `scan.received` | On a TCP `scan_result`, before `ack`; routed by `scan.received.scheduled` when it answers no command | `scan:<scanId>` |

## Architecture

```text
src/
├── main.ts                         bootstrap
├── config/                         tcpCommanderConfig
├── database/                       DatabaseModule (migrate, then expose), migrations
├── messaging/                      MessageBus on window.tcp-commander
├── commands/                       CommandsRepository: saveCommand, openScanCommand, findDueCommands, markCommandSent, completeCommand
├── connections/
│   ├── endpoint-connections.service.ts   TCP server, hello, reports, delivery, sweep, presence
│   ├── endpoint-connection.ts            One socket: id, endpoint, framing, task queue, send, reject
│   ├── endpoint-protocol.ts              FrameDecoder (stream → lines), parseEndpointFrame (zod)
│   └── command-events.consumer.ts        threats.detected / scan.received → commands
├── scan-requests/                  POST /endpoints/:uuid/scan
└── health/
```

## Design

**Commands are stored until answered** ([ADR-007](../../docs/adr/0007-commands-persisted-until-answered.md)). A command row is written before its RabbitMQ message
is acknowledged, and it is closed (`completed_at`) only when that endpoint answers, or, unsent and
with `failed_reason`, when its stored payload is corrupt. Only the
endpoint the command was sent to can close it. Open commands go out:

1. on every `hello`, including the ones already sent, because they may have been lost with the
   previous connection;
2. right away, when the instance that stores a command holds the endpoint's socket;
3. right away on the instance that holds the socket, when the `commands.pending` broadcast that
   the storing instance enqueued (outbox, same transaction as the command) reaches it;
4. on the sweep, every 5 s, for commands never sent or sent more than 60 s ago.

**One open scan per endpoint.** A partial unique index (`endpoint_uuid WHERE type = 'scan' AND
completed_at IS NULL`) makes repeated requests return the waiting command with
`alreadyPending: true`. Once that scan is answered, the next request queues a new one. There is no
expiry.

**Connections are leases** ([ADR-006](../../docs/adr/0006-tcp-connections-as-leases.md)). `endpoint.connected` carries `connectedUntil` (90 s ahead).
`connections.present` extends it every 30 s. When an instance crashes, its endpoints stop being
shown as connected once the lease runs out. Every event carries the `connectionId`, so stale
events of an older connection change nothing.

**Per-connection ordering.** Frames and deliveries of one connection run one after another, on a
promise chain in `EndpointConnection`, so replies and commands never interleave. A frame already
received is handled even if the endpoint hangs up meanwhile; only the reply is skipped, and the
endpoint resends anything it saw no `ack` for. While more than 32 tasks wait, the socket stops
reading (TCP backpressure) until half of them are done; an `error` reply counts until it is
written. A write the device does not take within `TCP_STALL_TIMEOUT_MS` (it stopped reading)
closes the connection; waiting on Postgres or RabbitMQ does not count. A second `hello` for the
same endpoint on this instance replaces the older socket, which is destroyed, so a device whose old
socket is half-open gets back in at once. Endpoints are not authenticated, so
anyone who knows a UUID can take over its connection (a known limitation, see
`docs/requirements.md`). A `hello` sent while another `hello` of the same endpoint is being
registered on this instance is refused with
`error "Endpoint is already connecting, connect again later"`. A refused connection is destroyed
1 s after its `error` frame, even if the device never closes its side. An endpoint that hangs up
while its `hello` is being registered is announced as disconnected and never registered.

**Connection limits.** A connection with no `hello` within `TCP_HELLO_TIMEOUT_MS` is destroyed, the
server accepts at most `TCP_MAX_CONNECTIONS`, and `TCP_IDLE_TIMEOUT_MS` (off by default) closes
silent ones; time spent paused by backpressure does not count as silence (the stall timeout covers
that). Shutdown destroys every accepted socket, including ones that never said `hello`.
`TCP_MAX_CONNECTIONS` counts sockets that have not said `hello` yet and is not per client, so one
host opening a socket every few ms can fill it and lock real devices out; a per-address limit is a
follow-up.

**Ack after confirm.** A `terminate_result` or `scan_result` is answered `ack` only after the
broker has confirmed the event. Its `commandId`, if any, must name a command of this endpoint of
the matching kind (`scan` or `terminate`), and a `terminate_result` must carry the `scanId` of its
`terminate`; otherwise it gets an `error` frame and is not published. A scan report over REST
closes only a `scan` command. A stored command whose payload is corrupt is logged and closed
unsent, with `failed_reason` set (its threats stay `pending`). If the confirm does not come, the
endpoint gets `error {ref, "send it again later"}` and resends. An event the bus refuses for good
(`NonRetryableError`, e.g. it fails its schema) gets `error` without `ref` instead, and a `hello`
is closed with `"Not accepted: invalid hello"`, so the endpoint does not resend it forever.

**Defensive parsing.** `FrameDecoder` reassembles frames split across TCP chunks (including a UTF-8
character split between two chunks) and splits chunks that hold several frames. A line, complete
or partial, longer than `MAX_FRAME_BYTES` closes the connection. A rejection that closes the
connection (this one, a report before `hello`, a refused `hello`) drops the frames still queued
and anything sent after it, then sends the `error` frame and its FIN. The socket closes when the
device answers with its own FIN (until then its data is read and dropped, so no reset loses the
`error` frame), or is destroyed after a second, so a device that never closes its side cannot
keep the connection open. A zod schema per frame type validates and
normalizes UUIDs (RFC 9562, as on REST), hashes (MD5 to SHA-512 hex) and dates (lowercase, ISO-8601 with a
required timezone offset) before anything is published. The field schemas come from
`@window/contracts`, and `scan_result` reuses the REST report's fields, so both channels apply the
same rules, including the 10,000-hash limit per report (and per `terminate_result`). A rejected frame gets one short `error`
message naming the first problem only (`hashes.0 must be a hex hash of 32, 40, 56, 64, 96 or 128 characters`). Any frame
other than `hello` sent before `hello` closes the connection.
Sockets use TCP keep-alive (30 s) and `noDelay`.

## Data

Schema `commander`, migrated by `src/database/migrations.ts`.

| Table | Key | Columns | Indexes |
| --- | --- | --- | --- |
| `commands` | `id` = `commandId` | `endpoint_uuid`, `type` (`scan`/`terminate`), `payload jsonb` (`{scanId, hashes}` for terminate), `created_at`, `sent_at`, `send_count`, `completed_at`, `failed_reason` (closed without an answer) | open commands `(endpoint_uuid, created_at) WHERE completed_at IS NULL`; unique open scan per endpoint |
| `outbox` | `id` | unpublished `scan.requested` events, published by `OutboxRelay` | unpublished rows |
| `schema_migrations` | `id` | `applied_at` | |

Completed commands are kept; no purge is implemented.

In memory, per instance: a `Map<endpointUuid, Connection>` of the sockets it holds. This is lost on
restart by design: endpoints reconnect, and the commands are still in Postgres.

## Performance and scaling

- **Stateful, scales with caveats.** Put an L4 (TCP) load balancer in front. Each instance holds
  some sockets and announces only its own connections. Commands live in Postgres, so any instance
  can store one.
- **Cross-instance delivery latency.** When the instance that consumes `threats.detected` (or
  handles a scan request) does not hold the endpoint's socket, the `commands.pending` broadcast
  wakes the owning instance: a scan request reaches a device on another instance in about 18 ms
  (p95 43 ms) instead of 2.8 s (p95 4.7 s), against 10 ms on the same instance
  (`tools/perf/tcp-command-latency.mjs`).
  Every instance receives one hint per command. A lost hint (broadcasts are not persistent) falls
  back to the next sweep, so up to `COMMAND_SWEEP_INTERVAL_MS` (5 s) later.
- **Sweep cost.** Each sweep runs one query for every endpoint the instance holds (`= ANY` of their
  uuids, served by the partial index on open commands), then `findDueCommands` only for the few
  endpoints with something due: at 10,000 connections with 1% due, about 200 queries and 150 ms
  per sweep (`tools/perf/tcp-sweep.mjs`).
- **Reconnect storm.** Hellos that arrive while a read of open commands runs share the next one
  (`findDueCommandsOf`, `= ANY` of their uuids), so 10,000 endpoints reconnecting at once cost a
  few reads plus one update per command sent, not 10,000 reads: every due command arrives within
  about 2.8 s, against 6.3 s with one read per hello (`tools/perf/tcp-hello-storm.mjs`). What is
  left is mostly the `endpoint.connected` confirm of each hello.
- **Presence** is one message per instance every 30 s, whatever the number of connections, and one
  `unnest` update in state-manager.
- **Rebalancing:** restarting an instance drops its sockets. Endpoints reconnect, possibly to
  another instance, and get every open command again on `hello`.
- **Clocks:** `endpoint.connected` events from different instances are ordered by each instance's
  clock, which is assumed NTP-synced ([architecture § 12.2](../../docs/architecture.md#122-known-limitations-and-risks), item 10).

## Tests

```bash
npm test -w services/tcp-commander
```

| Level | Files | Covers |
| --- | --- | --- |
| Unit | `src/**/*.spec.ts` | Frame decoding and validation, connection backpressure and timeouts, config validation, command consumer, scan request delivery rules |
| Integration | `test/*.int-spec.ts` | Real TCP sockets and PGlite: delivery after hello, refusing a connection that cannot be registered, disconnect and presence events, ack/error after confirm, resend on reconnect, a second `hello` replacing the first (refused while the first registers), `terminate_result` checked against its command, one queued delivery per connection, one read of open commands for hellos that arrive together, shutdown with a socket that never said `hello`, one open scan per endpoint (also under concurrent requests) |
