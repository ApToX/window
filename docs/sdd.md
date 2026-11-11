# Window — Software Design Document

Last updated: 2026-11-08 · Amit Binenfeld

## 1. Overview

Window is a threat intelligence backend that collects file-hash scans from endpoint devices, flags known-malicious hashes, and orders the endpoint to terminate them. It is built as four event-driven NestJS microservices on RabbitMQ and Postgres, with a React UI.

**What it does**

- **Ingests scans** from endpoints over REST (`POST /api/scan-results`) or TCP. A scan is a list of hashes of files that ran on the device.
- **Tracks endpoint state** (active, unstable, inactive) from the device's last contact and its self-reported next expected contact time.
- **Matches hashes** against a dynamic, user-managed list of known-malicious hashes.
- **Eliminates threats** by sending a `terminate` command over a persistent TCP connection and recording the per-hash outcome.
- **Shows it all** in a UI: a sortable, paginated endpoint table, a threats dialog, on-demand scans and hash-list management.

**Hard requirement:** messages must never be lost, even when a service, the broker or the database fails. Most of the design follows from that.

**Out of scope:** the endpoint agent itself (a simulator in `tools/endpoint-simulator` stands in), authentication and TLS (an open question, see section 8).

**Key terms**

| Term          | Meaning                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Endpoint      | A device identified by a UUID it generates itself. Created on its first REST report or TCP `hello`.                         |
| Scan / report | One list of hashes from an endpoint, keyed by an endpoint-generated `scanId`.                                               |
| Contact       | Any valid, identified message from an endpoint: a report, a TCP `hello` or `terminate_result`, or presence while connected. |
| Command       | A `scan` or `terminate` instruction Window sends over TCP, keyed by `commandId`, stored until answered.                     |
| Threat        | A malicious hash found in an endpoint's last scan, with an elimination status: pending, eliminated or failed.               |

## 2. Architecture

Endpoints report scans over REST and hold a TCP connection for commands; every step after ingestion is an event on RabbitMQ, and each service writes only its own Postgres schema.

![System architecture: 4 services, every RabbitMQ event, Postgres](architecture.png)

The synchronous paths are few and deliberate: the UI and endpoints call api-gateway, and the gateway proxies UI reads to state-manager and hash-analyzer and on-demand scan requests to tcp-commander. Everything that changes endpoint data moves through events.

## 3. Services

Each service has one job and its own Postgres schema; no service reads another's tables. They talk through events, except the gateway's synchronous calls for UI reads and scan requests.

| Service           | Purpose                                                                                                                                                                      | Owns (schema)                              | Consumes                                                                                                                                         | Publishes                                                                                                                                              | Ports                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| **api-gateway**   | Public edge for endpoints and the UI. Validates input, publishes scan reports with broker confirms, proxies reads to internal services. Stateless.                           | none                                       | none                                                                                                                                             | `scan.received`                                                                                                                                        | 3000 (HTTP)                      |
| **state-manager** | The only writer of endpoints, scans and threats. Records contact and TCP connections, derives state at query time, serves the endpoint read API.                             | `state`: endpoints, scans, threats, outbox | `scan.received`, `scan.requested`, `scan.analyzed`, `elimination.reported`, `endpoint.connected`, `endpoint.disconnected`, `connections.present` | `scan.persisted`, `threats.detected` (via outbox)                                                                                                      | 3001 (internal HTTP)             |
| **hash-analyzer** | Keeps the known-malicious list (CRUD) and returns verdicts from an in-memory cache, reloaded on every change.                                                                | `intel`: malicious_hashes                  | `scan.persisted`, `hashes.updated` (broadcast)                                                                                                   | `scan.analyzed`, `hashes.updated`                                                                                                                      | 3002 (internal HTTP)             |
| **tcp-commander** | Holds the endpoints' long-lived TCP connections, announces them as leases, stores and delivers `scan` / `terminate` commands, relays the answers. The only stateful service. | `commander`: commands, outbox              | `threats.detected`, `scan.received` (closes answered scans)                                                                                      | `endpoint.connected`, `endpoint.disconnected`, `connections.present`, `elimination.reported`, `scan.requested` (outbox), `scan.received` (TCP reports) | 3003 (internal HTTP), 4000 (TCP) |
| **web**           | React + MUI single-page app served by nginx.                                                                                                                                 | none                                       | none                                                                                                                                             | none                                                                                                                                                   | 8080                             |

**Public REST API** (all through api-gateway, prefix `/api`)

| Method                | Path                            | Purpose                                                                                                          |
| --------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `POST`                | `/scan-results`                 | Endpoint reports a scan. `202` after the broker confirms; `503` means retry with the same `scanId`.              |
| `GET`                 | `/endpoints`                    | Paginated, sortable endpoint list (`page`, `pageSize` up to 100, `sortBy`, `sortDir`). Proxied to state-manager. |
| `GET`                 | `/endpoints/:uuid/threats`      | Paginated threats of the endpoint's last scan with elimination status (`page`, `pageSize` up to 100), by hash.   |
| `POST`                | `/endpoints/:uuid/scan`         | Queue an on-demand `scan` command. Returns `{commandId, alreadyPending}`. Proxied to tcp-commander.              |
| `GET` `POST` `DELETE` | `/malicious-hashes[/:hash]`     | Manage the known-malicious list. Proxied to hash-analyzer.                                                       |
| `GET`                 | `/health/live`, `/health/ready` | Liveness; readiness is `503` while RabbitMQ is unreachable.                                                      |

**Code layout.** Every service uses the same NestJS shape: `main.ts` bootstraps only; `config/`, `database/`, `messaging/` and `health/` are infrastructure modules; each feature is a folder with its module, controller, service, DTOs and `*.spec.ts` unit tests. Integration tests sit in `test/*.int-spec.ts`.

## 4. Shared libraries

Three npm workspaces in `libs/` hold everything services must agree on, so a contract change is one edit that the compiler checks everywhere.

| Library             | What it holds                                                                                                                                                                                                            | Use it when                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `@window/contracts` | Domain types (`EndpointSummary`, `Threat`, `ScanResult`…), event payloads, `EXCHANGE` and `ROUTING_KEY` names, the queue-to-routing-key map (`SUBSCRIPTIONS`), and the TCP frame types (`EndpointFrame`, `WindowFrame`). | Adding or changing an event, an API model or a TCP frame. Start here.           |
| `@window/messaging` | `MessageBus`: declares the whole RabbitMQ topology, publishes with confirms, consumes with manual ack, retry (`Q.retry`, 5 s TTL, 10 attempts) and parking (`Q.parking`). `NonRetryableError` parks a message at once.   | Publishing or consuming any event.                                              |
| `@window/database`  | Postgres access (`Database`, `Queryable`), a per-schema migrator (`migrate`), the transactional outbox (`outboxMigration`, `enqueue`, `OutboxRelay`) and `createTestDatabase` (in-process PGlite) for tests.             | Any SQL, migration, or event that must be published atomically with a DB write. |

The libs are built on `npm install` (root `postinstall`), so rebuild them (`npm run build:libs`) after editing one.

## 5. Key flows

A scan travels as a chain of events, each published by the service that finished its step. No service calls the next one directly.

**Scan report → analysis → elimination**

1. The endpoint posts `{scanId, endpointUuid, hashes, nextExpectedAt}` to `POST /api/scan-results`.
2. api-gateway publishes `scan.received` and waits for the broker confirm: `202` on confirm, `503` after 5 s without one (the endpoint retries with the same `scanId`).
3. state-manager, in one transaction, upserts the endpoint, inserts the scan (`ON CONFLICT DO NOTHING`) and writes `scan.persisted` to its outbox. The outbox relay publishes it.
4. hash-analyzer checks the hashes against its in-memory set and publishes `scan.analyzed` with the malicious ones.
5. state-manager, in one transaction, marks the scan analysed, inserts threats as `pending`, and writes `threats.detected` (with a stable `commandId`) to the outbox.
6. tcp-commander stores a `terminate` command (idempotent by `commandId`) and sends it over TCP if the endpoint is connected.
7. The endpoint answers `terminate_result`; tcp-commander publishes `elimination.reported`, marks the command complete and acks the endpoint.
8. state-manager sets each threat to `eliminated` or `failed`.

**On-demand scan (from the UI)**

1. The UI calls `POST /api/endpoints/:uuid/scan`; api-gateway forwards it synchronously to tcp-commander.
2. tcp-commander stores a `scan` command, or reuses the one still open (one open scan per endpoint), and returns `{commandId, alreadyPending}`.
3. The command goes out over TCP now, or on the endpoint's next `hello`.
4. The endpoint answers over REST with the `commandId`. The report follows the chain above; tcp-commander also receives `scan.received` and closes the command.

**Endpoint offline.** Commands are rows in `commander.commands`, not in-memory messages. An open command is resent on every `hello` and after 60 s without an answer, so a dropped connection only delays it.

**Connections and presence.** On `hello`, tcp-commander publishes `endpoint.connected` with a lease (`connectedUntil` = now + 90 s) and renews it every 30 s with `connections.present`. A clean close publishes `endpoint.disconnected`. If tcp-commander crashes, the lease simply runs out, so an endpoint is never stuck as connected. Every event names its `connectionId`, so a late event from an old connection changes nothing.

**Endpoint state** is computed in SQL at query time, never stored, so it cannot go stale and needs no scheduler:

| State    | Rule                                                                                                                        |
| -------- | --------------------------------------------------------------------------------------------------------------------------- |
| active   | Connected (`connected_until > now`), or `now ≤ next_expected_at`.                                                           |
| unstable | Not active, and last contact is less than `INACTIVE_AFTER_MS` ago (default 1 day). No next expected time counts as overdue. |
| inactive | Not active, and last contact is older than `INACTIVE_AFTER_MS`.                                                             |

## 6. Data model and messaging contracts

One Postgres instance, one schema per service; splitting into separate databases later is a configuration change. Services refer to each other's data only by id, inside messages.

**Tables**

| Table                    | Key                      | Main columns                                                                                                                         | Notes                                                                    |
| ------------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `state.endpoints`        | `uuid` (from the device) | `last_seen_at`, `last_contact_at`, `next_expected_at`, `last_communication_type`, `last_scan_id`, `connection_id`, `connected_until` | `last_seen_at` and `last_contact_at` only move forward.                  |
| `state.scans`            | `id` = `scanId`          | `endpoint_uuid`, `communication_type`, `received_at`, `hashes[]`, `analyzed_at`, `malicious_count`                                   | `scanId` is the idempotency key; `malicious_count` is the threats count. |
| `state.threats`          | (`scan_id`, `hash`)      | `endpoint_uuid`, `status`, `detected_at`, `updated_at`                                                                               | Status: pending, eliminated, failed.                                     |
| `state.outbox`           | `id` (bigserial)         | `message_id`, `routing_key`, `payload`, `published_at`                                                                               | Published rows purged after 24 h.                                        |
| `intel.malicious_hashes` | `hash` (lowercase hex)   | `description`, `created_at`                                                                                                          | MD5 to SHA-512, 32–128 hex chars.                                        |
| `commander.commands`     | `id` = `commandId`       | `endpoint_uuid`, `type` (scan, terminate), `payload`, `sent_at`, `send_count`, `completed_at`                                        | At most one open `scan` per endpoint.                                    |

**Events.** All domain events go to the `window.events` topic exchange; the routing key is also the message type. Each consuming service has one durable quorum queue that all its instances share.

| Routing key             | Publisher                  | Consumer                     | Carries                                                                                               |
| ----------------------- | -------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `scan.received`         | api-gateway, tcp-commander | state-manager, tcp-commander | `scanId`, `commandId?`, `endpointUuid`, `hashes`, `nextExpectedAt`, `communicationType`, `receivedAt` |
| `scan.persisted`        | state-manager (outbox)     | hash-analyzer                | `scanId`, `endpointUuid`, `hashes`                                                                    |
| `scan.analyzed`         | hash-analyzer              | state-manager                | `scanId`, `endpointUuid`, `maliciousHashes`                                                           |
| `threats.detected`      | state-manager (outbox)     | tcp-commander                | `commandId`, `scanId`, `endpointUuid`, `hashes`                                                       |
| `elimination.reported`  | tcp-commander              | state-manager                | `commandId`, `scanId`, `endpointUuid`, `results[]`, `receivedAt`                                      |
| `endpoint.connected`    | tcp-commander              | state-manager                | `endpointUuid`, `connectionId`, `connectedAt`, `connectedUntil`                                       |
| `endpoint.disconnected` | tcp-commander              | state-manager                | `endpointUuid`, `connectionId`, `disconnectedAt`                                                      |
| `connections.present`   | tcp-commander              | state-manager                | `connectedUntil`, list of (`endpointUuid`, `connectionId`)                                            |
| `hashes.updated`        | hash-analyzer              | every hash-analyzer instance | `changedAt`; sent on the `window.broadcast` exchange so all instances reload.                         |

Anything no queue is bound for lands in `window.unroutable` (the alternate exchange) instead of vanishing.

**TCP protocol** (newline-delimited JSON, one long-lived connection opened by the endpoint)

| Direction         | Frames                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| endpoint → Window | `hello {endpointUuid, nextExpectedAt?}` first; then `terminate_result {commandId, scanId, results}`; `scan_result` is accepted but scans are normally answered over REST. |
| Window → endpoint | `welcome`; `scan {commandId}`; `terminate {commandId, scanId, hashes}`; `ack {ref}` once durably queued; `error {ref?, message}` meaning resend later.                    |

## 7. Web app

`apps/web` is a React + MUI + TanStack Query SPA, built with Vite and served by nginx, that talks only to api-gateway's `/api`.

| Folder                       | Contents                                                                                                                                                       |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/`                       | App shell (header, tabs), providers, MUI theme, light/dark toggle.                                                                                             |
| `features/endpoints/`        | `api.ts` (fetch calls), `hooks.ts` (`useEndpoints`, `useThreats`), `EndpointsPage`, and components: table, threats dialog, state and elimination chips.        |
| `features/malicious-hashes/` | `api.ts`, `hooks.ts` (`useMaliciousHashes`, `useAddMaliciousHash`), `MaliciousHashesPage`, table and add dialog.                                               |
| `shared/`                    | HTTP client (`request`, `ApiError`), query client, formatting, notifications, common components (`ConfirmDialog`, `CopyButton`, `QueryError`, `RelativeTime`). |

**Rules to keep**

- Features import only from `shared/`, never from each other or from `app/`.
- Each feature keeps the same split: `api.ts` for HTTP, `hooks.ts` for queries and mutations, a page, and `components/`.
- Server state lives in TanStack Query only. Lists refetch every 10 s (`REFRESH_INTERVAL_MS`) so endpoint state and elimination results stay current; there is no websocket push.
- Sorting and pagination are done by the server; the table passes `page`, `pageSize`, `sortBy` and `sortDir` through.

## 8. Reliability and design decisions

Delivery is at-least-once everywhere, and every handler is idempotent, so duplicates are harmless and nothing is dropped.

**How "no message is lost" is met**

| Failure                           | Mitigation                                                                                                                                |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Broker restarts                   | Durable exchanges, quorum queues, persistent messages.                                                                                    |
| Publish lost in flight            | Publisher confirms. REST returns `202` only after the confirm; TCP sends `ack` only after the confirm.                                    |
| Consumer starts after publisher   | Every service declares the whole topology on start; unroutable messages go to `window.unroutable`.                                        |
| Consumer crashes mid-handler      | Manual ack after the DB commit; unacked messages are redelivered.                                                                         |
| Handler keeps failing             | Copy to `Q.retry` (5 s TTL) up to 10 times, then `Q.parking` for an operator. `NonRetryableError` or a Postgres data error parks at once. |
| DB committed, event not published | Transactional outbox in state-manager; the relay claims rows with `FOR UPDATE SKIP LOCKED`, so several instances can relay.               |
| Duplicates from redelivery        | `scanId` / `commandId` primary keys with `ON CONFLICT DO NOTHING`; analysis applied once (`analyzed_at IS NULL`).                         |
| Endpoint offline                  | Commands persisted and resent on `hello` and after 60 s.                                                                                  |
| Crash hides a disconnect          | Connections are 90 s leases renewed every 30 s.                                                                                           |

**Key decisions** (full pros and cons in `docs/architecture-decisions.md`)

- **Choreography, not orchestration.** Services react to each other's events; adding a consumer needs no change to the publisher. Cost: the end-to-end flow is not visible in any one place (this doc and `docs/architecture.md` fill that gap).
- **Single writer.** Only state-manager writes endpoint, scan and threat data, so there are no cross-service write races.
- **State derived at read time.** No stored state column and no sweeper job; state is always correct and still sortable in SQL.
- **Commands stored until answered.** tcp-commander keeps commands in Postgres, not memory, so restarts and reconnects never lose one.
- **Synchronous on-demand scan.** The UI learns at once whether a scan was queued or already pending; if tcp-commander is down the user sees an error and retries.
- **In-memory hash cache per instance.** Verdicts need no DB round trip; each instance reloads on `hashes.updated` and every 30 s as a fallback.
- **Monorepo with shared contracts.** One `npm` workspace tree; types are checked across service boundaries at compile time.

**Scaling.** api-gateway, hash-analyzer and state-manager consumers scale horizontally as competing consumers. tcp-commander scales behind an L4 load balancer, but a command consumed by an instance without the socket waits up to 5 s for the owning instance's sweep. Postgres is the write ceiling.

**Known limitations**

- No authentication or TLS for endpoints, users or internal traffic.
- Parked messages have no alerting or replay tooling.
- No metrics or distributed tracing.
- Endpoint and server clocks are assumed NTP-synced (all timestamps in UTC); skew would flip state to unstable early or late.
- Endpoints must de-duplicate `terminate` by `commandId` (delivery is at-least-once).
- Hashes added to the list later do not re-check past scans.
- Scans and threats are kept indefinitely.

## 9. Build, run, test and deploy

One `docker compose up --build` runs the whole stack; Node 22+ is needed only for local development.

| Goal                  | Command                                                    | Result                                                                                                         |
| --------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Whole stack in Docker | `docker compose up --build`                                | UI on `localhost:8080`, API on `localhost:3000/api`, TCP on `localhost:4000`, RabbitMQ UI on `localhost:15672` |
| Simulated endpoints   | `docker compose --profile simulator up endpoint-simulator` | 8 fake devices reporting over REST and TCP                                                                     |
| Local dev             | `npm install`, `npm run infra:up`, `npm run dev`           | Postgres and RabbitMQ in Docker; all services and the UI on the host with watch mode                           |
| Simulator on host     | `npm run simulate`                                         | Tunable with `ENDPOINTS`, `INTERVAL_MS`, `MALICIOUS_RATIO`, `FLAKY_RATIO`, `ONCE=1`                            |

**Images.** One root `Dockerfile` builds any backend service (`--build-arg SERVICE=<name>`); `apps/web/Dockerfile` builds the UI into nginx. Configuration is by environment variable with local-friendly defaults, for example `INACTIVE_AFTER_MS` (state-manager), `HASH_REFRESH_INTERVAL_MS` (hash-analyzer), `PRESENCE_INTERVAL_MS` / `PRESENCE_LEASE_MS` (tcp-commander) and `PUBLISH_TIMEOUT_MS` (api-gateway).

**Tests**

| Level       | Location                                         | Covers                                                                                                                                        | Command             |
| ----------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Unit        | `src/**/*.spec.ts`; `apps/web/src/**/*.test.tsx` | One class or component with fakes: consumers, DTO validation, protocol parsing, UI with a mocked API                                          | `npm run test:unit` |
| Integration | `test/**/*.int-spec.ts`                          | Real SQL on in-process Postgres (PGlite), migrations, Nest HTTP apps, real TCP sockets; RabbitMQ retry and parking when `RABBITMQ_URL` is set | `npm run test:int`  |
| End-to-end  | `e2e/tests/*.spec.ts` (Playwright)               | The UI in Chromium against the running stack: threat detection and elimination, endpoint state, on-demand scans, hash list                    | `npm run test:e2e`  |

Run e2e against `docker compose up -d --build` with the simulator off, so test endpoints stay on the first page. `npm test` runs unit and integration together; `npm run lint` and `npm run typecheck` cover the rest.
