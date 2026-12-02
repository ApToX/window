# api-gateway

The public edge of Window. Endpoint devices post scan results here, and the UI calls its `/api`.
It validates input, publishes scan reports to RabbitMQ and waits for the broker's confirm. UI reads,
hash-list changes and on-demand scans are forwarded to the internal API of the service that owns
the data. It is stateless and owns no data.

System-wide design: [docs/architecture.md](../../docs/architecture.md) ·
reasoning: [ADR-008](../../docs/adr/0008-synchronous-on-demand-scan-request.md),
[one gateway](../../docs/architecture.md#32-one-gateway-for-endpoints-and-the-ui).

## Run

From the repository root:

| Goal | Command |
| --- | --- |
| Whole stack in Docker | `docker compose up --build` (gateway on `localhost:3000`) |
| Only this service on the host, watch mode | `npm run infra:up`, then `npm run dev -w services/api-gateway` |
| Production build | `npm run build -w services/api-gateway`, then `npm start -w services/api-gateway` |
| Docker image | `docker build --build-arg SERVICE=api-gateway .` |

On the host, point it at the Compose broker, whose user is `window`:
`RABBITMQ_URL=amqp://window:window@localhost:5672`. The default `amqp://localhost:5672` logs in
as `guest`, and the Compose broker has no such user.

The gateway needs only RabbitMQ to accept reports. The UI routes also need state-manager,
hash-analyzer and tcp-commander; while one of them is down, its routes answer `502`, and `504`
when it does not answer in time.

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `RABBITMQ_URL` | `amqp://localhost:5672` | Broker connection |
| `STATE_MANAGER_URL` | `http://localhost:3001` | Endpoint list and threats. Upstream URLs are `http(s)` origins only; a path, query, fragment or credentials are refused at boot |
| `HASH_ANALYZER_URL` | `http://localhost:3002` | Malicious-hash list |
| `TCP_COMMANDER_URL` | `http://localhost:3003` | On-demand scan commands |
| `WEB_ORIGIN` | `http://localhost:5173` | Allowed CORS origin (the Vite dev server) |
| `PUBLISH_TIMEOUT_MS` | `5000` | How long a report waits for the broker confirm before `503` |
| `UPSTREAM_TIMEOUT_MS` | `10000` | How long a UI request waits for state-manager, hash-analyzer or tcp-commander before `504` |
| `SCAN_RESULTS_RATE_LIMIT` | `600` | `POST /scan-results` per client address per window, then `429` with `Retry-After`; `0` = off |
| `UI_WRITE_RATE_LIMIT` | `600` | UI writes (`POST`/`DELETE` under `/endpoints` and `/malicious-hashes`) per client address per window; `0` = off |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Rate-limit window |
| `TRUST_PROXY` | unset | Express `trust proxy` (`true`, a hop count, or addresses and ranges): proxies whose `X-Forwarded-For` names the client. Unset, clients behind one proxy share its limit. While port 3000 is published, set it only to the proxy's exact address: `true` or a hop count trusts every client, and a range such as `uniquelocal` every client in it, so they pick their own address and skip the limits |

## API

All routes are under `/api`. Bodies are JSON; unknown fields are rejected (`400`). Writes past the
rate limits answer `429` with `Retry-After`.

| Method | Path | Handled by | Notes |
| --- | --- | --- | --- |
| `POST` | `/scan-results` | this service | `{scanId, commandId?, endpointUuid, hashes[], nextExpectedAt}` → `202 {accepted, scanId}`. `503` or `429` = not queued, retry with the same `scanId` (after `Retry-After` for `429`) |
| `GET` | `/endpoints` | state-manager | `page`, `pageSize` (≤ 100), `sortBy`, `sortDir`; validated by state-manager |
| `GET` | `/endpoints/:uuid/threats` | state-manager | `page`, `pageSize` (≤ 100); threats of the last scan; validated by state-manager; `404` for an unknown endpoint |
| `POST` | `/endpoints/:uuid/scan` | tcp-commander | `202 {commandId, alreadyPending}`. `504` = no answer in time, the scan may be queued: refresh |
| `GET` | `/malicious-hashes` | hash-analyzer | `page`, `pageSize` (≤ 500) |
| `POST` | `/malicious-hashes` | hash-analyzer | `{hash, description?}`; adds, or updates the description |
| `DELETE` | `/malicious-hashes/:hash` | hash-analyzer | `204`, or `404` when not listed |
| `GET` | `/health/live` | this service | Liveness (terminus); checks no dependency |
| `GET` | `/health/ready` | this service | Readiness (terminus): `503` while RabbitMQ is unreachable; upstreams are not checked. The Compose health check uses it |

Scan report validation (`scanResultSchema` in `libs/contracts`, shared with the TCP `scan_result` frame): `scanId`,
`endpointUuid` and `commandId` are UUIDs; `hashes` holds at most 10,000 hex strings of 32, 40, 56,
64, 96 or 128 characters (MD5 to SHA-512, any case); an empty list is a valid clean scan; `nextExpectedAt` is an
ISO-8601 date with a `Z` or `±hh:mm` offset (a time more than 30 days ahead is clamped to 30 days); unknown fields are rejected. A `400` lists every
problem as `field message` lines in `message`.

## Architecture

```text
src/
├── main.ts                 bootstrap: config, configureApp, listen
├── app.setup.ts            body limit (2 MB), helmet, CORS, /api prefix
├── config/                 gatewayConfig (registerAs)
├── scan-results/           POST /scan-results: controller that validates with scanResultSchema and publishes scan.received
├── endpoints/              GET list and threats, POST scan (forwarded)
├── malicious-hashes/       list, add, delete (forwarded)
├── upstream/               UpstreamClient: fetch to internal services
├── rate-limit/             @nestjs/throttler options: per-address write limit (429)
├── messaging/              publish-only MessageBus
├── validation/             ZodValidationPipe: parses a body or query, else 400
└── health/                 liveness and readiness
```

`configureApp` is shared by `main.ts` and the integration tests, so the tests run the same HTTP
setup as production.

## Design

**A report is accepted only once it is safe.** `ScanResultsController` publishes
`scan.received` on the MessageBus and answers `202` only after RabbitMQ confirms the
message is on disk. A missing confirm (timeout or broker down) becomes `503`, and the endpoint
sends the same report again. Nothing is held in memory between the request and the broker.

**Duplicates are expected and harmless.** The message id is `scan:<scanId>`, and state-manager
stores a scan once per `scanId`, so a retried report is counted once.

**Normalization at the edge.** UUIDs and hashes are lowercased, duplicate hashes in one report are
dropped, `nextExpectedAt` is rewritten as ISO-8601 UTC, and the gateway adds
`communicationType: REST` and `receivedAt` (Window's clock). `receivedAt` is what state-manager
uses as "last seen".

**Forwarding, not re-implementing.** UI routes pass the query and body through unchanged. The
owning service validates them, and its status code and error body come back as they are. A
successful answer labelled JSON reaches the client byte for byte, unparsed (Express still adds the
weak `ETag` and answers `304` to `If-None-Match`): a parse and re-serialize per read cost the
gateway a third of its throughput on 500-row pages.
`UpstreamClient` has a 10 s timeout. It answers `502` when the upstream is unreachable or sends a
body that is not JSON, such as an HTML page from a proxy in between, and `504` when it does not
answer in time or a write's answer breaks off after the status: a write may then have committed, so the message says the outcome is unknown and to
refresh. Only `Retry-After` is copied from the upstream response headers, and the upstream request
is aborted when the client disconnects.
Identical reads in flight together share one upstream request: while a `GET` for an upstream URL
is pending, the same `GET` waits for its answer instead of sending another (many dashboards poll
the same first page every 10 s). Nothing is kept once it settles, so no answer is older than one
upstream round trip. Each client still gets its own `ETag` check, and the shared request is
aborted only when every client waiting for it has disconnected. Writes are never shared.

**Publish-only bus.** The gateway consumes no queue, but `MessageBus.start()` still declares the
whole topology, so a report published before any consumer has started still reaches a durable
queue. The bus starts in `onApplicationBootstrap`, before the HTTP server accepts requests.

**On-demand scans are synchronous** ([ADR-008](../../docs/adr/0008-synchronous-on-demand-scan-request.md)): the UI learns whether the scan was queued or
was already waiting. If tcp-commander is down the UI gets an error and can retry; the request is
never dropped silently.

## Data

None. The gateway is stateless; it owns no schema and keeps no cache.

Messages published: `scan.received` (persistent, with publisher confirm).

## Performance and scaling

- **Stateless, scales horizontally.** Run N replicas behind an HTTP load balancer that checks
  `/api/health/ready`. Each replica holds one AMQP connection.
- **Report latency** is one validation pass plus one broker confirm round trip, typically a few
  milliseconds. The worst case is `PUBLISH_TIMEOUT_MS` (5 s), then `503`.
- **Body size:** up to 2 MB (`MAX_BODY_SIZE`), enough for 10,000 SHA-512 hashes (about 1.3 MB).
  nginx in `apps/web` allows the same 2 MB. Express's default limit of 100 kB would refuse large
  reports before validation ran.
- **UI reads** add one internal HTTP hop. Pagination and sorting happen in the owning service's
  database.
- **Known limits:** endpoint traffic and UI traffic share this service, so a burst of reports
  competes with the UI. At large scale they could get separate gateways ([architecture § 3.2](../../docs/architecture.md#32-one-gateway-for-endpoints-and-the-ui)). With a
  very large malicious list, adding or deleting a hash can outlast the 10 s upstream timeout
  (`504` although the change was committed). See [architecture § 12.2](../../docs/architecture.md#122-known-limitations-and-risks), item 12.
- **Security:** there is no authentication and no TLS (an open question). `helmet` sets security
  headers, and CORS allows only `WEB_ORIGIN`.
- **Rate limits** use `@nestjs/throttler` (a global guard). Reads are not counted; all UI writes of an
  address share one budget. The default storage is in memory, so each replica allows the full limit
  ([architecture § 12.2](../../docs/architecture.md#122-known-limitations-and-risks)). Load tests and `npm run stress` send from one address
  above the defaults: start their stack with `SCAN_RESULTS_RATE_LIMIT=0 UI_WRITE_RATE_LIMIT=0`.

## Tests

```bash
npm test -w services/api-gateway
```

| Level | Files | Covers |
| --- | --- | --- |
| Unit (`npm run test:unit`) | `src/**/*.spec.ts` | Report body schema (`scanResultSchema`), controller payload mapping and 503 on an unconfirmed publish, `UpstreamClient` error mapping |
| Integration (`npm run test:int`) | `test/*.int-spec.ts` | The real Nest HTTP app with `configureApp`: routing, validation, body limit, forwarding, readiness |
