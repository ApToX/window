# state-manager

The **only writer** of endpoint, scan and threat data. It applies scan reports, verdicts,
elimination results and TCP connection events from RabbitMQ. It publishes the next step of the
scan chain through a transactional outbox, and serves the endpoint list (state, sorting,
pagination) to api-gateway.

System-wide design: [docs/architecture.md](../../docs/architecture.md) ·
reasoning: [ADR-002](../../docs/adr/0002-state-manager-single-writer.md),
[ADR-003](../../docs/adr/0003-at-least-once-delivery-with-outbox.md),
[ADR-005](../../docs/adr/0005-endpoint-state-computed-at-read-time.md),
[ADR-006](../../docs/adr/0006-tcp-connections-as-leases.md).

## Run

From the repository root:

| Goal | Command |
| --- | --- |
| Whole stack in Docker | `docker compose up --build` |
| Only this service on the host, watch mode | `npm run infra:up`, then `npm run dev -w services/state-manager` |
| Production build | `npm run build -w services/state-manager`, then `npm start -w services/state-manager` |
| Docker image | `docker build --build-arg SERVICE=state-manager .` |

On the host, set `RABBITMQ_URL=amqp://window:window@localhost:5672`. The default URL logs in as
`guest`, and the Compose broker has no such user.

On start, the service migrates the `state` schema before anything can use the database. Consumers
then register their handlers, and consuming and the outbox relay start on application bootstrap.

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3001` | Internal HTTP port (not published by Compose) |
| `DATABASE_URL` | `postgres://window:window@localhost:5432/window` | Postgres |
| `RABBITMQ_URL` | `amqp://localhost:5672` | Broker |
| `INACTIVE_AFTER_MS` | `86400000` (1 day) | How long after it was last seen (`last_seen_at`) an overdue endpoint stays unstable before it is shown as inactive |

## Internal API

Called by api-gateway only. Unknown query parameters are rejected (`400`).

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/endpoints` | `page` (≥ 1, default 1), `pageSize` (1–100, default 20), `sortBy` (`uuid` `state` `lastSeenAt` `nextExpectedAt` `threatsCount` `lastCommunicationType`, default `lastSeenAt`), `sortDir` (default `desc`) → `Page<EndpointSummary>` |
| `GET` | `/endpoints/:uuid/threats` | `page` (≥ 1, default 1), `pageSize` (1–100, default 20) → `Page<Threat>` of the endpoint's last scan, ordered by hash; `404` for an unknown endpoint |
| `GET` | `/health/live` | Liveness (terminus); checks no dependency |
| `GET` | `/health/ready` | Readiness (terminus): `503` while Postgres or RabbitMQ is unreachable or the RabbitMQ consumer channel is closed; the Compose health check uses it |

## Messaging

Queue `window.state-manager` (quorum), shared by all instances.

| Consumes | Handler | Effect |
| --- | --- | --- |
| `scan.received` | `ScansService.recordScan` | Upsert the endpoint, insert the scan, outbox `scan.persisted` (skipped for a clean, empty scan) |
| `scan.requested` | `ScansService.recordScanRequest` | Mark the endpoint as waiting for the requested scan (`scan_command_id`, `scan_requested_at`); ignored if already answered or superseded, or if the endpoint has not reported or connected yet (tcp-commander still keeps the command) |
| `scan.analyzed` | `ScansService.recordVerdicts` | Mark the scan analysed, insert threats as `pending`, outbox `threats.detected` with a new `commandId` |
| `elimination.reported` | `ScansService.recordElimination` | Set threats to `eliminated` / `failed` (`eliminated` is final); the answer counts as TCP contact |
| `endpoint.connected` | `ConnectionsService.recordConnection` | Create the endpoint if new, record the connection and its lease |
| `endpoint.disconnected` | `ConnectionsService.recordDisconnection` | Clear that connection; the disconnect time is the last contact |
| `connections.present` | `ConnectionsService.extendConnectionLeases` | Extend the leases of the listed connections |

| Publishes (via outbox) | When |
| --- | --- |
| `scan.persisted` | A new scan with at least one hash was stored |
| `threats.detected` | Verdicts found at least one malicious hash |

## Architecture

```text
src/
├── main.ts                     bootstrap
├── config/                     stateManagerConfig
├── database/                   DatabaseModule (async provider: migrate, then expose), migrations
├── messaging/                  MessageBus + OutboxRelay; parkOnPermanentDbError
├── scans/                      write side: ScansService + ScanEventsConsumer
├── connections/                TCP presence: ConnectionsService + ConnectionEventsConsumer
├── endpoints/                  read side: EndpointsService, controller, zod query schemas
└── health/
test/                           integration tests on PGlite + shared fixtures
```

## Design

**Single writer** ([ADR-002](../../docs/adr/0002-state-manager-single-writer.md)). No other service touches the `state` schema, so there are no write races
between services. Other services learn about endpoints only through events.

**Idempotent handlers** ([ADR-003](../../docs/adr/0003-at-least-once-delivery-with-outbox.md)). Delivery is at least once, so every handler can safely run twice:

- `scans.id = scanId` with `ON CONFLICT DO NOTHING`. A redelivered report changes nothing and
  enqueues nothing. A report reusing another endpoint's `scanId` is parked.
- Verdicts apply only while `analyzed_at IS NULL`. Threats use `(scan_id, hash)` as their key.
- Elimination updates change a row only when the status differs.
- Connection events are tied to their `connectionId`. An older `endpoint.connected` is ignored, and
  a disconnect or presence event applies only to the connection it names. A disconnect clears the
  id, so a late presence event cannot revive the connection.

**Out-of-order tolerant.** Instances consume in parallel. `last_seen_at` (any contact, presence
included) and `last_contact_at` (the latest report, `hello` or terminate answer) only move forward.
`next_expected_at` and `last_communication_type` come from the message with the newest
`last_contact_at`, and `last_scan_id` from the scan with the newest `received_at`. A presence check
processed between a report and its handling therefore never hides that report. Every comparison
reads the endpoint row itself (`last_scan_received_at` is kept on it for that), because `ON
CONFLICT DO UPDATE` re-reads the row after waiting on a concurrent report while a subquery would
still see the older snapshot. `test/scans-concurrency.int-spec.ts` covers this on a real Postgres.

Deploying migration `002-last-scan-received-at`: replace all state-manager instances at once
rather than one by one. An older instance still running sets `last_scan_id` without
`last_scan_received_at`, so a newer one can briefly point an endpoint back at an older scan, until
that endpoint's next report.

**Transactional outbox.** Events are written to `state.outbox` in the same transaction as the data.
`OutboxRelay` from `@window/database` publishes them with confirms. It polls every 1 s, and
consumers nudge it right after a commit. It claims rows with `FOR UPDATE SKIP LOCKED`, so several
instances can relay side by side. Published rows are purged after 24 h.

**State is computed when read** ([ADR-005](../../docs/adr/0005-endpoint-state-computed-at-read-time.md)). No state column and no scheduler. In SQL:

| Rank | State | Rule |
| --- | --- | --- |
| 0 | active | `connected_until > now`, or `now <= next_expected_at` |
| 1 | unstable | otherwise, and `now - last_seen_at < INACTIVE_AFTER_MS` (no next expected time counts as overdue) |
| 2 | inactive | otherwise |

Sorting by `state` sorts by this rank (severity), not alphabetically. Ties and `NULL`s are ordered
deterministically: `NULLS LAST` (only `nextExpectedAt` and `threatsCount` can be `NULL`), then
`uuid`.

**`threatsCount` is honest about pending analysis.** It is `NULL` while the last scan still waits
for verdicts, so a scan that has not been checked never looks clean. It is `0` for a clean, empty
scan, which is marked as analysed on insert.

**Errors are sorted into retryable and permanent.** Postgres data and constraint errors (SQLSTATE
classes 22 and 23) become `NonRetryableError` and are parked at once. Verdicts for a scan that was
never stored are parked too, and so is a report reusing another endpoint's `scanId` (whole: its
contact and command closure are dropped with it, a trade-off accepted for a collision). A database
outage (`isDbUnavailable`) is retried every 5 s for as long as it lasts, without using up attempts
(ADR-009). Anything else goes through the retry
queue (5 s delay, 10 attempts).

## Data

Schema `state`, migrated by `src/database/migrations.ts` (`000-outbox`, `001-init`,
`002-last-scan-received-at`, `003-drop-unused-indexes`, `004-endpoints-desc-indexes`,
`005-drop-endpoints-last-seen-desc-index`).

| Table | Key | Columns | Indexes |
| --- | --- | --- | --- |
| `endpoints` | `uuid` (from the device) | `created_at`, `last_seen_at`, `last_contact_at`, `next_expected_at` (nullable), `last_communication_type` (`REST`/`TCP`), `last_scan_id` (no FK, it would be circular), `last_scan_received_at`, `connection_id`, `connected_at`, `connected_until`, `scan_command_id`, `scan_requested_at` | `last_seen_at` (read backwards for descending sorts); `next_expected_at` ascending and `DESC NULLS LAST` (both list sort directions, `NULL`s last) |
| `scans` | `id` = `scanId` | `endpoint_uuid` → endpoints, `communication_type`, `received_at`, `next_expected_at`, `hashes text[]`, `analyzed_at`, `malicious_count`, `command_id` | partial on `command_id` |
| `threats` | `(scan_id, hash)` | `endpoint_uuid` → endpoints, `status` (`pending`/`eliminated`/`failed`), `detected_at`, `updated_at` | |
| `outbox` | `id` bigserial | `message_id`, `routing_key`, `payload jsonb`, `created_at`, `published_at` | partial on `id WHERE published_at IS NULL` |
| `schema_migrations` | `id` | `applied_at` | |

Scans and threats are kept indefinitely; only the last scan per endpoint is shown. Retention is an
open question.

## Performance and scaling

- **Consumers scale horizontally** as competing consumers on one queue. Correctness comes from the
  database (upserts, guarded updates), not from message order. Each instance holds up to 20
  unacknowledged messages (prefetch) and a pool of 10 Postgres connections.
- **Each event is one short transaction** with 1–3 statements. Threats and connection batches are
  written in one statement each with `unnest`, not row by row.
- **The endpoint list is one statement**: the page and its `count(*)`, so one snapshot and one
  round trip (the threats read likewise). It picks the page from `endpoints` alone and joins the
  last scan for the page rows only; sorting by `threatsCount`
  joins every endpoint to its last scan first. State is computed per row, so sorting by `state`
  reads every endpoint, and offset pagination reads every row before the page. Beyond that the
  options are: keyset instead of offset pagination, read replicas, a materialised state column
  kept by a sweeper, and time partitions for `scans` and `threats` (architecture § 10).
- **Postgres is the ceiling.** One primary carries every write and the read API.
- **Known inefficiency** ([architecture § 12.2](../../docs/architecture.md#122-known-limitations-and-risks), item 11): clean reports and clean verdicts write no outbox
  rows but still nudge the relay. This costs empty passes under heavy, mostly clean traffic.

## Tests

```bash
npm test -w services/state-manager
```

| Level | Files | Covers |
| --- | --- | --- |
| Unit | `src/**/*.spec.ts` | Consumers (routing, parking on permanent errors, relay nudges), query schema validation |
| Integration | `test/*.int-spec.ts` | Real SQL on in-process Postgres (PGlite): idempotent scans and verdicts, out-of-order reports, connection leases and stale events, state derivation and thresholds, sorting and pagination, the HTTP API |
