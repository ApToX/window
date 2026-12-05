# Window

A threat intelligence system that detects malicious activity on endpoint devices. Endpoints report
the hashes of files that ran on them; Window checks them against a list of known malicious hashes,
tracks each endpoint's state, and tells the endpoint to terminate the malicious files.

Built as event-driven NestJS microservices on RabbitMQ and Postgres, with a React UI.

- [Features](#features)
- [Architecture](#architecture)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [API](#api)
- [Testing](#testing)
- [Project structure](#project-structure)
- [Documentation](#documentation)
- [Contributing](#contributing)

## Features

- **Scan ingestion** over REST (`POST /api/scan-results`) or over TCP in answer to a `scan`
  command. Endpoints identify themselves with their own UUID and say when they will report next.
- **Endpoint state**: active, unstable or inactive, computed from the TCP connection, the last
  contact and the next expected time (inactive after 1 day by default).
- **Hash analysis** against a dynamic, user-managed list of known-malicious hashes (MD5 to
  SHA-512).
- **Elimination**: a `terminate` command over TCP for every malicious file found, with the outcome
  recorded per file.
- **UI**: a sortable, paginated endpoint table, a threats dialog with elimination status,
  on-demand scans, and management of the malicious list, in light or dark mode.
- **No lost messages**: at-least-once delivery end to end, with publisher confirms, retry and
  parking queues, a transactional outbox, and idempotent handlers.

## Architecture

![System architecture: 4 services, every RabbitMQ event, Postgres](docs/architecture.png)

| Component                                                    | Role                                                                                                                         |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| [`services/api-gateway`](services/api-gateway/README.md)     | Public REST edge for endpoints and the UI; publishes reports with broker confirms (`202` / `503`) and proxies reads           |
| [`services/state-manager`](services/state-manager/README.md) | The only writer of endpoints, scans and threats; derives state at query time; transactional outbox                           |
| [`services/hash-analyzer`](services/hash-analyzer/README.md) | The known-malicious list (Postgres plus an in-memory cache) and verdicts                                                     |
| [`services/tcp-commander`](services/tcp-commander/README.md) | Endpoint TCP connections (published as leases); `scan` and `terminate` commands, stored until answered                      |
| [`apps/web`](apps/web/README.md)                             | React + MUI + TanStack Query UI                                                                                              |
| [`libs/*`](libs/)                                            | Shared [contracts](libs/contracts/README.md), [messaging](libs/messaging/README.md) and [database](libs/database/README.md) |

A scan moves through the services as a chain of events:

```text
api-gateway / tcp-commander --scan.received--> state-manager --scan.persisted--> hash-analyzer
  --scan.analyzed--> state-manager --threats.detected--> tcp-commander --elimination.reported--> state-manager
```

The full design (flows, messaging, state, data model, scalability, limitations) is in
[docs/architecture.md](docs/architecture.md).

## Getting started

### Prerequisites

- Docker with Docker Compose
- Node.js 22 or later, for local development and tests

### Run everything in Docker

```bash
docker compose up --build
```

| What                | Where                                        |
| ------------------- | -------------------------------------------- |
| UI                  | http://localhost:8080                        |
| API                 | http://localhost:3000/api                    |
| Endpoint TCP port   | `localhost:4000`                             |
| RabbitMQ management | http://localhost:15672 (`window` / `window`) |

Feed it data with simulated endpoints (8 devices reporting over REST and TCP):

```bash
docker compose --profile simulator up endpoint-simulator
```

### Local development

Postgres and RabbitMQ run in Docker; the services and the UI run on the host with hot reload.

```bash
npm install
```

```bash
npm run infra:up
```

```bash
npm run dev
```

The UI is then on http://localhost:5173 (Vite proxies `/api` to the gateway on :3000).
`npm run dev:backend` and `npm run dev:frontend` start each half on its own. Start the endpoint
simulator on the host with:

```bash
npm run simulate
```

`npm install` also builds the shared libraries. Services use their `dist/` builds, so run
`npm run build:libs` after editing anything in `libs/`.

## Configuration

Every setting is an environment variable with a default that suits local development. Each
service checks its settings with a zod schema at startup and refuses to start on an invalid value
(a port outside 1–65535, so `PORT=0` for a random port is refused; a duration that is not a
positive whole number; an empty value), naming the variable.

| Service       | Variable                    | Default | Meaning                                                    |
| ------------- | --------------------------- | ------- | ---------------------------------------------------------- |
| state-manager | `INACTIVE_AFTER_MS`         | 1 day   | Time since last contact after which an endpoint is inactive |
| hash-analyzer | `HASH_REFRESH_INTERVAL_MS`  | 30 s    | Fallback reload of the cached malicious list               |
| tcp-commander | `COMMAND_SWEEP_INTERVAL_MS` | 5 s     | How often open commands are checked for delivery           |
| tcp-commander | `COMMAND_RESEND_AFTER_MS`   | 60 s    | When an unanswered command is sent again                   |
| tcp-commander | `PRESENCE_INTERVAL_MS`      | 30 s    | How often open connections are announced                   |
| tcp-commander | `PRESENCE_LEASE_MS`         | 90 s    | How long a connection counts as open after an announcement |
| tcp-commander | `MAX_FRAME_BYTES`           | 1 MiB   | Longest accepted TCP frame                                 |
| api-gateway   | `PUBLISH_TIMEOUT_MS`        | 5 s     | Wait for the broker's confirm before answering `503`       |
| api-gateway   | `UPSTREAM_TIMEOUT_MS`       | 10 s    | Wait for an internal service before answering `502`        |

Each service also reads its `PORT`, `DATABASE_URL` and `RABBITMQ_URL`; the service READMEs list the
rest. The simulator takes `ENDPOINTS` (default 5 on the host), `INTERVAL_MS`, `MALICIOUS_RATIO`,
`FLAKY_RATIO` and `ONCE=1`.

## API

All routes are served by api-gateway under `/api`.

| Method                | Path                           | Purpose                                                                                                  |
| --------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `POST`                | `/scan-results`                | An endpoint reports a scan: `{scanId, commandId?, endpointUuid, hashes[], nextExpectedAt}` → `202`, or `503` (retry with the same `scanId`) |
| `GET`                 | `/endpoints`                   | Paginated, sortable endpoint list                                                                        |
| `GET`                 | `/endpoints/:uuid/threats`     | Threats of the endpoint's last scan, with elimination status                                             |
| `POST`                | `/endpoints/:uuid/scan`        | Queue an on-demand `scan` command → `202 {commandId, alreadyPending}`                                    |
| `GET` `POST` `DELETE` | `/malicious-hashes[/:hash]`    | Manage the known-malicious list                                                                          |
| `GET`                 | `/health/live`, `/health/ready` | Liveness and readiness                                                                                  |

Endpoints also keep a TCP connection (newline-delimited JSON): they send `hello`, receive `scan` and
`terminate`, answer `scan` over REST with the `commandId` and `terminate` with a
`terminate_result` frame. Parameters, limits and the frame formats are in
[docs/architecture.md § 3.3](docs/architecture.md#33-public-rest-api) and
[§ 8.4](docs/architecture.md#84-tcp-protocol).

## Testing

| Level           | Where                                                               | Covers                                                                                                                          | Command             |
| --------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| **Unit**        | `src/**/*.spec.ts` in each workspace; `apps/web/src/**/*.test.tsx`  | One class or component with fakes: consumers, zod request validation, protocol parsing, scan requests, UI components with a mocked API | `npm run test:unit` |
| **Integration** | `test/**/*.int-spec.ts` in each service and lib                     | Real SQL against in-process Postgres ([PGlite](https://pglite.dev)), migrations, Nest HTTP apps, real TCP sockets              | `npm run test:int`  |
| **End-to-end**  | `e2e/specs/*.spec.ts` ([Playwright](https://playwright.dev))        | The UI in Chromium against the whole stack: detection and elimination, endpoint state, on-demand scans, the hash list          | `npm run test:e2e`  |
| **Load**        | `load/tests/*.ts` ([k6](https://grafana.com/docs/k6/))              | The REST API under a report rate, dashboard users, list changes and scan requests, with the end-to-end time from report to threat | `npm run test:load` |

`npm test` runs unit and integration tests together and needs no Docker. The RabbitMQ retry and
parking test runs only when a broker is given:

```bash
RABBITMQ_URL=amqp://window:window@localhost:5672 npm run test:int -w @window/messaging
```

PGlite has a single connection, so it never runs two transactions at once. The concurrency tests
(`*-concurrency.int-spec.ts`: outbox relays sharing rows, racing scan requests, racing reports;
`connection-loss.int-spec.ts`: Postgres dropping connections)
run only against a real Postgres server. Each test creates a throwaway database there and drops it
afterwards:

```bash
POSTGRES_SERVER_URL=postgres://window:window@localhost:5432/window npm run test:int
```

End-to-end and client performance tests (`npm run test:perf`) run against the Docker stack with the
simulator off; see [e2e/README.md](e2e/README.md).

**Stress test.** `npm run stress` ([`tools/stress/hash-list.mjs`](tools/stress/hash-list.mjs))
loads hash-analyzer with a large list (1M hashes by default) and a burst of changes, on a throwaway
stack with several instances (`docker compose up -d --build --scale hash-analyzer=3`). It is not
part of `npm test`; the script's header describes its four scenarios and settings. Before it
measures or checks, each scenario waits until every instance holds exactly what the database holds.
With the defaults the run currently **fails** by design of the current code: each add or delete
waits for a full reload, which outlasts the gateway's 10 s timeout, so most get a `502` although
they commit, while verdicts stay correct. With `LIST_SIZE=10000` it passes. The measurements are in
[docs/architecture.md § 12.2, item 12](docs/architecture.md#122-known-limitations-and-risks).

**Load tests.** `npm run test:load` runs [k6](https://grafana.com/docs/k6/) from the `grafana/k6`
image (no local install) against the running stack: the endpoint fleet reporting scans, people
reading the dashboard and analysts changing the malicious list and asking endpoints to scan, all at
once, while probes time each report until its threat is visible. `PROFILE` picks `smoke` (default,
about 30 s), `load`, `stress` or `soak`; `npm run test:load:smoke` is the quick check. Budgets fail
the run. Run it on a throwaway stack with the simulator off: every report leaves endpoints behind.
`smoke` and `load` (50 reports/s) pass. `stress` fails: one state-manager instance falls behind from
about 80–110 reports/s, and once RabbitMQ holds tens of thousands of messages api-gateway answers
`503` to some reports. See [load/README.md](load/README.md).

**Chaos test.** `npm run chaos` ([`tools/chaos/chaos.mjs`](tools/chaos/chaos.mjs)) keeps endpoint
traffic flowing (REST reports, TCP terminate answers, on-demand scans) while it kills, restarts and
freezes containers at random, Postgres and RabbitMQ included. It then checks that nothing was lost
or left stuck: every accepted report stored and analysed, every threat terminated, outboxes and
queues empty, endpoints active with their newest scan. Run it only on a throwaway stack; `SEED`
replays a fault sequence, and `TARGETS`, `ACTIONS`, `MIN_DOWN_S` and `MAX_DOWN_S` shape it (see the
script's header).

Lint, formatting and types:

```bash
npm run lint && npm run format:check && npm run typecheck
```

### Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every pull request to `dev` and every
push to `dev`, in three jobs:

| Job      | Runs                                                                                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------- |
| `static` | `npm ci`, lint, format check, typecheck, build, `npm audit --omit=dev --audit-level=high`                        |
| `test`   | `npm test` with Postgres and RabbitMQ from `docker-compose.yml`, so the real-server and broker tests run as well |
| `e2e`    | After the other two pass: the whole Docker stack, then `npm run test:e2e`; a failure uploads the report and logs |

Load, performance, stress and chaos tests stay out of it: they need a throwaway stack.

To run the same workflow before pushing, use [local-ci](https://local-ci.dev), which runs the jobs in
the official runner image against the working tree:

```bash
npx run-local-ci run --workflow .github/workflows/ci.yml
```

It needs Linux or macOS with Node and a running Docker engine, and ports 5432, 5672, 15672, 3000,
4000 and 8080 free on the Docker host. On Windows, run it inside a WSL2 distro that has its own
Docker Engine, from a clone in the Linux filesystem (a checkout under `/mnt/c` is slow and may carry
CRLF line endings). [`.github/local-ci.Dockerfile`](.github/local-ci.Dockerfile) is the runner image
local-ci builds for this repo; it adds Docker Compose and forwards the stack's ports, which
GitHub-hosted runners have without it. A full run takes about 30 minutes.

`npm ci` installs exactly what `package-lock.json` lists. The lockfile carries the Linux builds of
`@swc/core` and `lightningcss` next to the Windows ones; a lockfile rewritten on Windows can drop
them, and then every service test fails in CI with `Cannot find module '@swc/core-linux-x64-gnu'`.

## Project structure

```text
apps/web/                React UI
services/                api-gateway, state-manager, hash-analyzer, tcp-commander
libs/                    contracts, messaging, database (shared, built to dist/)
e2e/                     Playwright end-to-end and performance tests
load/                    k6 load tests of the REST API (run in Docker)
tools/endpoint-simulator Test client that simulates endpoint devices over REST and TCP
tools/stress             Load test for the malicious list
tools/chaos              Fault-injection test: kills and freezes containers under traffic
docs/                    Architecture, requirements and ADRs
Dockerfile               One image for any backend service (--build-arg SERVICE=<name>)
docker-compose.yml       The whole stack, plus the optional simulator and load (k6) profiles
```

Every service has the same NestJS layout (`config/`, `database/`, `messaging/`, `health/`, then one
folder per feature), and the UI is organised by feature; see
[docs/architecture.md § 3.5](docs/architecture.md#35-code-layout) and [§ 9](docs/architecture.md#9-web-app).

## Documentation

| Document                                     | Contents                                                                                    |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [docs/requirements.md](docs/requirements.md) | The task description, and the clarified and open questions with the assumptions implemented |
| [docs/architecture.md](docs/architecture.md) | The design: services, flows, messaging, state, data model, scalability, limitations         |
| [docs/adr/](docs/adr/)                       | Architecture decision records, one per key decision                                         |
| [GLOSSARY.md](GLOSSARY.md)                   | The project's vocabulary                                                                    |
| Service, lib and app READMEs                 | How to run each part, its configuration, API, design and tests                              |

## Contributing

- Branch from `dev` and open pull requests against `dev`.
- Use conventional commits with a scope: `feat(web): ...`, `fix(scans): ...`, `docs(repo): ...`.
- Run `npm run lint`, `npm run format:check`, `npm run typecheck` and `npm test` before pushing.
  [CI](#continuous-integration) runs them, the build and the end-to-end tests on every pull request.
- When a change affects one of the questions in [docs/requirements.md](docs/requirements.md),
  update it; when it makes a decision that is hard to reverse, add an ADR.
