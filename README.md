<div align="center">

# Window

**An innovative threat intelligence system designed to detect malicious activity on endpoint devices.**

<sub>Home Training · Task Description</sub>

</div>

---

## Contents

- [1. Objective](#1-objective)
- [2. Core features](#2-core-features)
  - [a. Data reception](#a-data-reception)
  - [b. State management](#b-state-management)
  - [c. Hashes analyse](#c-hashes-analyse)
  - [d. Elimination](#d-elimination)
  - [e. User interface](#e-user-interface)
  - [f. Error handling](#f-error-handling)
- [3. Guidelines](#3-guidelines)

---

## 1. Objective

Design and develop ‘Window’ — an innovative threat intelligence system designed to detect
malicious activity on endpoint devices.

Endpoint devices will report periodically or on demand on files activities to the server.
‘Window’ will manage the endpoint devices state, declare whether malicious indicators are
detected and prevent such.

---

## 2. Core features

### a. Data reception

1. ‘Window’ sends `scan` command via TCP channel and receives endpoint device scan result.
2. REST endpoint for receiving endpoint device’s scan result.
3. Scan result: list of file hashes which executed on endpoint.
4. Endpoint devices will identify with UUID (not generated on ‘Window’ but on endpoint).
5. Each endpoint call/response will include the expected time of the next call.

### b. State management

1. Manage and show the state of each endpoint device.
2. An endpoint device which did not contact ‘Window’ on the next expected time will be
   considered **unstable**.
3. An endpoint device which did not contact ‘Window’ on the next expected time **and** 1 day
   (configurable) passed since its last contact will be considered **inactive**.
4. The endpoint entity will be created on its REST first call.

### c. Hashes analyse

1. Maintain a dynamic list of known malicious file hashes. The incoming hashes from endpoints
   will be compared with that list to conclude which are malicious.

### d. Elimination

1. ‘Window’ sends `terminate` command via TCP channel with list of the malicious files found
   for the endpoint device.

### e. User interface

**1. Endpoints**

| # | Column | Notes |
|:-:|--------|-------|
| 1 | UUID | |
| 2 | State | |
| 3 | Last seen | |
| 4 | Next expected date | |
| 5 | Threats count | Last call malicious files count. Click on threats will show the detected malicious hashes and their elimination status. |
| 6 | Last communication type | REST, TCP |

**2.** Use sorting and pagination.

### f. Error handling

1. Messages must not be lost, even in the event of error.

---

## 3. Guidelines

**a.** Use microservices architecture which each service has its own role.

**b.** Allowed programming languages, frameworks and services:

| Layer | Allowed |
|-------|---------|
| Backend | Node.js with NestJS |
| Frontend | React |
| Database | Postgres, MSSQL, Mysql, Mongodb |
| Message queue | Rabbitmq |

**c.** Include unit and integration tests.

**d.** Endpoint devices are out of scope, instead include test clients on your project, those
could be written in any programming language.

**e.** Include Dockerfile and docker-compose files.

**f.** Upload your project to a private GitHub repository or send a compressed file via email
containing all source code with a README file that provides setup and usage instructions, as
well as any assumptions made during development.

---

<div align="center">

# Solution

</div>

## Contents

- [4. Architecture](#4-architecture)
- [5. Getting started](#5-getting-started)
- [6. API](#6-api)
- [7. Tests](#7-tests)
- [Questions](#questions)

---

## 4. Architecture

Event-driven microservices on a RabbitMQ topic exchange, with **state-manager as the single
writer** of endpoint data. Diagrams (flows, topology, state, data model) and the per-service
scalability analysis are in **[docs/architecture.md](docs/architecture.md)**. The reasoning behind
each decision, with its pros and cons, is in
**[docs/architecture-decisions.md](docs/architecture-decisions.md)**.

Each service and lib has its own README (how to run it, configuration, API, design, data,
performance, tests); the links are in the first column.

| Service | Role |
|---------|------|
| [`services/api-gateway`](services/api-gateway/README.md) | REST edge for endpoints and the UI; publishes with broker confirms (202 / 503) |
| [`services/state-manager`](services/state-manager/README.md) | Owns endpoints, scans, threats and connections; derives state at query time; transactional outbox |
| [`services/hash-analyzer`](services/hash-analyzer/README.md) | Dynamic known-malicious list (Postgres + in-memory cache), verdicts |
| [`services/tcp-commander`](services/tcp-commander/README.md) | Persistent endpoint TCP connections (published as leases); `scan` / `terminate` commands, stored until answered, one open scan per endpoint |
| [`apps/web`](apps/web/README.md) | React + MUI UI: sortable, paginated endpoint table, threats dialog, on-demand scans, malicious-hash management |
| [`libs/contracts`](libs/contracts/README.md) · [`libs/messaging`](libs/messaging/README.md) · [`libs/database`](libs/database/README.md) | Shared types, RabbitMQ reliability layer, Postgres + migrations + outbox |
| `tools/endpoint-simulator` | Test client simulating endpoint devices over REST and TCP |
| `e2e` | Playwright end-to-end tests against the running stack |

Every service follows the same NestJS layout: one module per feature, plus infrastructure modules.

```text
services/state-manager/
├── src/
│   ├── main.ts                     bootstrap only
│   ├── app.module.ts               imports ConfigModule and the feature modules
│   ├── config/                     typed config (registerAs), injected via `<name>Config.KEY`
│   ├── database/                   DatabaseModule (async provider runs migrations first), migrations
│   ├── messaging/                  MessagingModule (RabbitMQ bus, outbox), started on bootstrap
│   ├── health/                     HealthModule
│   ├── endpoints/                  feature: module, controller, service, dto/, *.spec.ts (unit)
│   ├── connections/                feature: TCP connection events, *.spec.ts (unit)
│   └── scans/                      feature: module, service, event consumer, *.spec.ts (unit)
└── test/                           *.int-spec.ts (integration) and shared fixtures
```

Feature folders per service:

| Service | Feature folders |
|---------|-----------------|
| `api-gateway` | `scan-results`, `endpoints`, `malicious-hashes`, `upstream` |
| `state-manager` | `scans` (write side), `connections` (who is connected), `endpoints` (read side) |
| `hash-analyzer` | `malicious-hashes` (list, CRUD, cache), `analysis` (verdicts) |
| `tcp-commander` | `connections` (TCP server, protocol, presence, event consumer), `commands` (repository), `scan-requests` (internal API) |

Consumers register their handlers in `onModuleInit`, and `MessagingModule` starts consuming in
`onApplicationBootstrap`. Nest runs that hook in the deepest modules first, so the bus is up
before tcp-commander opens its TCP port.

The UI (React, MUI, TanStack Query) is organized by feature in the same way:

```text
apps/web/src/
├── main.tsx
├── app/                            App shell (header, tabs), providers, MUI theme, light/dark toggle
├── features/
│   ├── endpoints/                  api.ts, hooks.ts, EndpointsPage, components/ (table, threats dialog, chips)
│   └── malicious-hashes/           api.ts, hooks.ts, MaliciousHashesPage, components/ (table, add dialog)
├── shared/                         HTTP client, query client, formatting, notifications, common components
└── test/                           render helper and fetch mock
```

Features import from `shared/` only, never from each other or from `app/`.

## 5. Getting started

Requires Docker, and Node 22+ for local development.

**Everything in Docker**

```bash
docker compose up --build
```

```bash
docker compose --profile simulator up endpoint-simulator
```

| What | Where |
|------|-------|
| UI | http://localhost:8080 |
| API | http://localhost:3000/api |
| RabbitMQ management | http://localhost:15672 (`window` / `window`) |
| Endpoint TCP port | `localhost:4000` |

**Local development** (Postgres and RabbitMQ in Docker, services on the host)

```bash
npm install
```

```bash
npm run infra:up
```

```bash
npm run dev
```

```bash
npm run simulate
```

Configuration is by environment variable; defaults suit local development. Notable ones:
`INACTIVE_AFTER_MS` (state-manager, default 1 day), `HASH_REFRESH_INTERVAL_MS` (hash-analyzer),
`COMMAND_SWEEP_INTERVAL_MS` / `COMMAND_RESEND_AFTER_MS` / `PRESENCE_INTERVAL_MS` (30 s) /
`PRESENCE_LEASE_MS` (90 s) (tcp-commander), `PUBLISH_TIMEOUT_MS` (api-gateway). Simulator:
`ENDPOINTS`, `INTERVAL_MS`, `MALICIOUS_RATIO`, `FLAKY_RATIO`, `ONCE=1`.

## 6. API

| Method | Path | Notes |
|--------|------|-------|
| `POST` | `/api/scan-results` | `{scanId, commandId?, endpointUuid, hashes[], nextExpectedAt}` → `202 {accepted, scanId}`; `503` = retry with the same `scanId`. `commandId` when answering a `scan` command. Body up to 2 MB (10,000 hashes) |
| `GET` | `/api/endpoints` | `page`, `pageSize` (≤100), `sortBy` (`uuid` `state` `lastSeenAt` `nextExpectedAt` `threatsCount` `lastCommunicationType`), `sortDir`. Rows include `connected`; `nextExpectedAt` is `null` until the endpoint gives one; `threatsCount` is `null` while the last report is being analysed |
| `GET` | `/api/endpoints/:uuid/threats` | `page`, `pageSize` (≤100). One page of the malicious hashes of the last scan with elimination status, ordered by hash, with the `total` |
| `POST` | `/api/endpoints/:uuid/scan` | Queues a `scan` command, sent over TCP now or when the endpoint connects → `202 {commandId, alreadyPending}` (a scan still waiting is reused) |
| `GET` `POST` `DELETE` | `/api/malicious-hashes[/:hash]` | Manage the known-malicious list |
| `GET` | `/api/health/live` · `/api/health/ready` | Liveness · readiness (`503` while RabbitMQ is unreachable) |

TCP protocol: newline-delimited JSON. The endpoint connects and sends `hello {endpointUuid,
nextExpectedAt?}`; Window sends `scan` and `terminate`; the endpoint answers `scan` over REST with
the `commandId` and `terminate` with a `terminate_result` frame. Details in
[docs/architecture.md § 6.2](docs/architecture.md#62-messages-and-api-contracts-libscontracts).

## 7. Tests

Three levels, each in its own place:

| Level | Where | What it covers | Needs |
|-------|-------|----------------|-------|
| **Unit** | `src/**/*.spec.ts` in each workspace; `apps/web/src/**/*.test.tsx` | One class or component with fakes: consumers, DTO validation, protocol parsing, scan requests, UI components with a mocked API | Nothing |
| **Integration** | `test/**/*.int-spec.ts` in each service and lib | Real SQL against in-process Postgres ([PGlite](https://pglite.dev)), migrations, Nest HTTP apps, real TCP sockets; RabbitMQ retry and parking | Nothing; the RabbitMQ test needs a broker |
| **End-to-end** | `e2e/tests/*.spec.ts` ([Playwright](https://playwright.dev)) | The UI in Chromium against the whole stack, with test endpoints reporting over REST and TCP: threat detection and elimination, endpoint state, on-demand scans, the hash list | The Docker stack |

```bash
npm test
```

```bash
npm run test:unit
```

```bash
npm run test:int
```

The RabbitMQ integration test (retry → redelivery, poison → parking) runs when a broker is given:

```bash
npm run infra:up
```

```bash
RABBITMQ_URL=amqp://window:window@localhost:5672 npm run test:int -w @window/messaging
```

End-to-end, against the stack (the simulator should be off, so test endpoints stay on the first page):

```bash
docker compose up -d --build
```

```bash
npm run install-browsers -w @window/e2e
```

```bash
npm run test:e2e
```

`E2E_BASE_URL` (default `http://localhost:8080`) and `E2E_TCP_HOST` / `E2E_TCP_PORT` (default
`localhost:4000`) point the tests at another deployment. A failed run leaves a trace and screenshot
in `e2e/test-results`; `npm run test:e2e:ui -w @window/e2e` opens the interactive runner.

### Client performance

[`e2e/perf/ui.perf.ts`](e2e/perf/ui.perf.ts) measures what the UI costs the browser, against the
same running stack (simulator off), with the production build served on :8080:

```bash
npm run test:perf
```

Each phase (loading the app, 30 s of refreshes on a 100-row list, opening and paging the threats
dialog of an endpoint with `PERF_THREATS` threats, default 1,000) reports main-thread CPU (busy
time, script, style, layout), long tasks, frame times (fps, p95 and worst frame), JS heap after a
garbage collection, DOM nodes and listeners, and network (requests, failures, bytes, slowest
request); the page load also reports TTFB, FCP, LCP and CLS. While polling, every refresh changes
every row (rewritten in the network layer), which is the worst case. Results print as a table and
are attached as `perf.json` to the HTML report in `e2e/perf-report`. Budgets in the spec are soft
assertions: a run reports every phase and fails if any budget was exceeded.

`PERF_CPU_THROTTLE=4` emulates a CPU four times slower. The run adds `PERF_THREATS` hashes marked
`perf-test` to the malicious list and removes them at the end; the seeded endpoint stays. Chromium
only (it reads the DevTools protocol). `PerfProbe` ([`e2e/perf/probe.ts`](e2e/perf/probe.ts)) can
measure any other flow: attach it to a page before navigating, then wrap steps in `measure`.

### Stress test: the malicious list at scale

[`tools/stress/hash-list.mjs`](tools/stress/hash-list.mjs) loads hash-analyzer with a large list
and a burst of changes, on a stack with several hash-analyzer instances. It is not part of `npm test`.
Use a throwaway stack: its reports leave a few endpoints behind.

```bash
docker compose up -d --build --scale hash-analyzer=3
```

```bash
npm run stress
```

| Scenario | What it does | Reports |
|---|---|---|
| **S1 Big list** | Seeds `LIST_SIZE` hashes (default 1,000,000) into Postgres; one API change makes every instance reload | Per instance: read time, time to build the Set (the event loop is blocked meanwhile), peak container memory |
| **S2 Change burst** | `CHANGES` adds (default 1,000) at `CONCURRENCY` (default 50) | Add latency; full reads per instance (single-flight keeps this far below one per change) |
| **S3 Scans during reloads** | `SCAN_REPORTS` reports (default 300) while S2 runs, plus a probe timing hash-analyzer's API every 100 ms | Report latency, probe latency (spikes are event-loop pauses); every RabbitMQ work, retry and parking queue must drain |
| **S4 Correctness** | 50 delete-and-re-add edits, then several reports containing every added hash | Each report must come back with all of them as threats, whichever instance analysed it |

Only correctness fails the run (exit code 1): failed requests, missed hashes, messages left in a
queue. Timings and memory are printed for discussion; no limits are agreed yet (see
[§ 7, item 12](docs/architecture-decisions.md#7-known-limitations-and-risks) in the decisions doc). The
seeded rows are marked `stress-test` and removed at the end; `KEEP=1` keeps them, so a rerun skips
seeding. `LIST_SIZE=5000000 npm run stress` tries a bigger list. Before it measures or checks, each
scenario waits until every instance holds exactly what the database holds.

With the defaults (1M hashes) the run currently **fails**, by design of the current code: each add
or delete waits for a full reload, which outlasts the gateway's 10 s timeout, so most get a 502
although they commit. Verdicts stay correct. The measurements are in § 7, item 12 of the decisions doc.
With `LIST_SIZE=10000` it passes.

---

## Questions

### Clarified

Answers to the questions asked so far, and how each is implemented.

1. **Two ways a scan result arrives.** Window sends `scan` over TCP and gets the result back, or
   the endpoint reports over REST at its next connection time (not necessarily a fixed interval).
2. **Endpoint first seen over TCP.** It is registered on its first TCP `hello` (`endpoint.connected`).
3. **Next expected time.** Set by the endpoint and reported to Window, which tracks it.
4. **Contact.** Any valid, identified communication: a scan report (REST or TCP), a TCP `hello` or
   `terminate_result`, and presence while connected.
5. **Malicious list updates.** Over REST (`/api/malicious-hashes`).
6. **Threats count.** Refers to the last report, so a clean report resets it to 0. History is not
   shown (it is kept in the database).
7. **Scan for an inactive endpoint.** Allowed; the command waits and is sent when the endpoint
   connects.
8. **No next expected time yet** (registered over TCP, not reported yet). Any state may be shown.
   *Chosen:* active while connected, then unstable (no time given counts as overdue), then
   inactive; "Next expected" shows "—".
9. **Connected but silent.** Active for as long as the TCP connection is open. *Implemented* as a
   lease that tcp-commander extends every 30 s, so a crashed instance cannot keep endpoints active.
10. **Channels.** Every endpoint uses both: TCP carries commands, REST carries the answers. A scan
    report answering a `scan` command carries its `commandId`, which closes the command.
11. **Who opens the TCP connection.** The endpoint.
12. **Hiding inactive endpoints.** No, they stay listed.
13. **Pending commands** (our choice). One open `scan` per endpoint; asking again returns it
    (`alreadyPending`). No expiry. A `terminate` is still delivered after a newer clean report,
    because the file may still be on disk.
14. **Duplicate reports** (our choice). `scanId` is required on every report, so a retried report
    is counted once.
15. **Clocks.** The clocks of endpoints and of Window's instances are assumed to be NTP-synced.
    All timestamps are stored and exchanged in UTC (ISO-8601). The UI shows them in the viewer's
    local time.

### Open

Each lists the assumption implemented until clarified.

1. **Scan content.** *Assumed:* an empty hash list is a valid, clean scan; hashes are hex, 32–128
   characters (MD5 to SHA-512), case-insensitive.
2. **Inactivity threshold.** *Assumed:* one global setting (`INACTIVE_AFTER_MS`), not per endpoint.
3. **Scan for a UUID Window has never seen.** *Assumed:* accepted and kept until that endpoint
   connects. Should it be refused?
4. **Elimination status.** *Assumed:* `pending` until the endpoint answers `eliminated` or
   `failed`; no separate "sent" status and no automatic retry of a failed elimination.
   `terminate` is delivered at least once, so endpoints must de-duplicate by `commandId`.
5. **Security.** No authentication of endpoints (REST/TCP) or UI users, and no TLS. Is this in scope?
6. **Who may edit the malicious list,** and is there a feed to import?
7. **Retention.** Scans and threats are kept indefinitely; published outbox rows are purged after
   24 h. Required retention?
8. **Parked messages.** Messages that keep failing wait in `*.parking` queues for an operator; no
   alerting or replay tooling is included.
