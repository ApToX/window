# load

[k6](https://grafana.com/docs/k6/) load tests of Window's REST API. They run in the
`grafana/k6:2.4.0` image from the `load` Compose profile, inside the Compose network, so no k6
install is needed. They target a stack that is already running.

## Run

```bash
docker compose up -d --build
```

The `smoke` profile stays under the gateway's per-address rate limits. `load`, `stress` and `soak`
send more from the one k6 address, so start their stack with the limits off:
`SCAN_RESULTS_RATE_LIMIT=0 UI_WRITE_RATE_LIMIT=0 docker compose up -d --build`.

```bash
npm run test:load:smoke
```

```bash
PROFILE=load npm run test:load
```

Use a throwaway stack with the simulator **off**. Every report creates or updates an endpoint and
stores a scan, malicious reports leave `terminate` commands and scan requests leave `scan` commands
waiting for endpoints that never connect, and none of it is cleaned up. Malicious hashes the tests add are marked `load-test` and
removed in the same iteration. Don't run a load test alongside `npm run test:perf`, which measures
the browser's CPU.

| Command                                          | Script (`load/tests/`) | Load                                                     |
| ------------------------------------------------ | ---------------------- | -------------------------------------------------------- |
| `npm run test:load`                              | `mixed.ts`             | All scenarios at once, with the selected `PROFILE`       |
| `npm run test:load:smoke`                        | `mixed.ts`             | All scenarios at once, always the `smoke` profile        |
| `npm run test:load:ingestion -w @window/load`     | `ingestion.ts`         | Scan reports plus pipeline probes                        |
| `npm run test:load:dashboard -w @window/load`     | `dashboard.ts`         | Dashboard readers, after one seeding report per endpoint |
| `npm run test:load:hash-list -w @window/load`     | `hash-list.ts`         | Malicious list reads and changes                         |
| `npm run test:load:scan-requests -w @window/load` | `scan-requests.ts`     | On-demand scan requests                                  |

[`run.sh`](run.sh) runs the script in the k6 container. It prints k6's summary and writes it as JSON
to `load/results/<script>-<profile>.json` (ignored by git), so runs with different profiles keep
their own file. A run exits non-zero when any budget below is broken.

## Profiles

`PROFILE` picks how hard a run pushes (default `smoke`). The values are in
[`config/profiles.ts`](config/profiles.ts).

| Profile  | Scan reports                                 | Dashboard readers | List changes | Scan requests | Fleet | Length |
| -------- | -------------------------------------------- | ----------------- | ------------ | ------------- | ----- | ------ |
| `smoke`  | 5/s                                          | 2                 | 1 per 5 s    | 1 per 5 s     | 20    | 30 s   |
| `load`   | 50/s                                         | 20                | 1 per 5 s    | 1/s           | 1,000 | 5 min  |
| `stress` | ramps 10 → 100 → 300 → 600/s, then down to 0 | ramps to 50       | 1/s          | 5/s           | 5,000 | 9 min  |
| `soak`   | 20/s                                         | 10                | 1 per 30 s   | 1 per 10 s    | 1,000 | 1 h    |

Every profile also runs one or two pipeline probes for the whole run.

## Scenarios

| Scenario (`scenarios/`)  | What one iteration does                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `scan-ingestion.ts`      | A random endpoint of the fleet reports a scan of 1–10 files; 5% of reports contain EICAR, so the whole chain runs for them |
| `pipeline-latency.ts`    | A new endpoint reports EICAR, then the probe polls its threats every 250 ms until one shows up (`scan_to_threat_ms`)        |
| `dashboard-reads.ts`     | The default endpoint list, another sort, another page, then the threats of an endpoint that has some, 2–5 s apart. Seeding makes the newest report malicious, so the first page always has one |
| `hash-list-changes.ts`   | Opens the malicious list's first page, adds a random hash and removes it again                                             |
| `scan-requests.ts`       | Asks a random endpoint of the fleet to scan now; the first request per endpoint stores a command through tcp-commander's outbox, later ones reuse it |

Reports arrive at a fixed rate (k6's arrival-rate executors) whatever the response times, as a real
fleet does. api-gateway answers `202` as soon as RabbitMQ holds a report, so the report latency alone
cannot show the services falling behind: `scan_to_threat_ms` does. It covers the report, state-manager
storing it, hash-analyzer's verdicts, state-manager storing the threat, and the threat readable over
the API.

## Budgets

In [`config/thresholds.ts`](config/thresholds.ts). Each test checks the budgets of the scenarios it
runs.

| Metric                                                      | Budget          |
| ----------------------------------------------------------- | --------------- |
| Failed requests (`http_req_failed`)                         | under 1%        |
| Checks (status codes and bodies)                            | over 99%        |
| `POST /api/scan-results`, p95                               | under 500 ms    |
| `GET /api/endpoints`, p95                                   | under 800 ms    |
| `GET /api/endpoints/:uuid/threats`, p95                     | under 500 ms    |
| `GET /api/malicious-hashes`, p95                            | under 800 ms    |
| `POST` and `DELETE /api/malicious-hashes`, p95              | under 2 s       |
| `POST /api/endpoints/:uuid/scan`, p95                       | under 500 ms    |
| `scan_to_threat_ms`, p95                                    | under 5 s       |
| `pipeline_timeouts` (threat not visible within 30 s)        | 0               |

Requests are tagged by route (`name`), so the summary and the budgets group them by route rather
than by URL.

## Current results

Measured on 2026-11-17 on Docker Desktop, one instance of each service, running `smoke`, `load` and
`stress` in that order on one fresh stack:

- **`smoke` passes.** p95: reports 60 ms, endpoint list 305 ms, malicious list 253 ms, list changes
  240 ms, scan requests 273 ms, report to threat 349 ms.
- **`load` (50 reports/s) passes.** p95: reports 115 ms, endpoint list 147 ms, threats 48 ms,
  malicious list 126 ms, list changes 128 ms, scan requests 86 ms, report to threat 669 ms; 0 probe
  timeouts and 0 of 23,385 requests failed. The outboxes never held more than 10 (state-manager) and
  1 (tcp-commander) unpublished rows.
- **`stress` fails: one state-manager falls behind from about 80–110 reports/s.** Its queue started
  growing while k6's target was between 78 and 110 reports/s; every report costs it two messages
  (`scan.received`, `scan.analyzed`). The queues peaked at 82,000 (state-manager) and 49,000
  (tcp-commander) messages. RabbitMQ then confirmed more slowly than api-gateway's 5 s timeout, so
  3,718 reports got `503` and 3.6% of all requests failed. Every request budget broke (report p95
  6.4 s, endpoint list 7.4 s), 27 probes timed out, and k6 reached 1,000 users and dropped 46,208
  iterations. The outboxes stayed under 30 unpublished rows throughout.
  Nothing was lost: once the queues drained, about 20 minutes after the run, every stored scan was
  analyzed, the outboxes were empty and nothing was retried or parked. The 100,949 stored scans are
  the 97,231 accepted reports plus the 3,718 that got `503`: RabbitMQ had kept those too, its
  confirm just came late, so an endpoint's retry would be a duplicate (ignored by `scanId`). The
  drain rate swung between about 37 and 250 messages a second; while it was slow, state-manager and
  Postgres were CPU-bound and most Postgres sessions were in `COMMIT`.

An earlier `stress` run on the same machine, before the scan request scenario, peaked lower (21,000
tcp-commander messages, 14 failed requests) and drained at about 130 messages/s: on Docker Desktop
the results vary from run to run. Scaling state-manager (`--scale state-manager=3`) is the next lever
to measure.

Before the relay sent a batch's publishes together, `load` failed: it awaited each row's confirm in
turn, which capped it at 35–58 rows/s, so verdicts waited up to about 100 s. The probe that found it
is `scan_to_threat_ms`: api-gateway's own latency stayed flat throughout, because a report is
accepted as soon as RabbitMQ holds it.

## Layout

```text
load/
├── config/
│   ├── profiles.ts         smoke, load, stress and soak: rates, users, fleet size, length
│   ├── thresholds.ts       budgets, grouped by scenario
│   └── targets.ts          api-gateway's URL (BASE_URL)
├── helpers/
│   ├── api-client.ts       typed calls to api-gateway, each tagged with its route
│   └── test-data.ts        endpoint fleet, scan reports, random hashes, think time
├── scenarios/              one function per user journey (the scenario's exec)
├── tests/                  runnable k6 scripts: options (scenarios + budgets), setup, exports
├── results/                run summaries (ignored)
└── run.sh                  runs one script in the k6 container, summary named by profile
```

k6 runs the `.ts` files itself (no build step), so imports inside `load/` keep their `.ts`
extension. Request and response shapes come from `@window/contracts` with `import type`, which k6
drops before it runs a file. `npm run typecheck -w @window/load` checks them against the contracts and
`@types/k6`.

## Settings

| Variable   | Default                  | Purpose                                                        |
| ---------- | ------------------------ | -------------------------------------------------------------- |
| `PROFILE`  | `smoke`                  | How hard the run pushes                                        |
| `BASE_URL` | `http://api-gateway:3000` in Compose, `http://localhost:3000` otherwise | api-gateway, without `/api`        |

With k6 installed on the host, the scripts also run directly: `k6 run load/tests/mixed.ts`.

## Not covered

- **The TCP channel.** k6 has no raw TCP client (only HTTP, WebSockets and gRPC), so connection load
  (`hello`, presence, `terminate` delivery) stays with the endpoint simulator and the chaos test. A
  custom k6 build with a TCP extension (xk6) could add it.
- **On-demand scans reaching an endpoint.** The fleet never connects over TCP, so scan requests
  stop at the stored command and `scan.requested`; delivery and the answer are the TCP channel's.
- **Several instances.** The tests drive whatever the stack runs; scale it first, for example
  `docker compose up -d --scale hash-analyzer=3`.
