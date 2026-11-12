# e2e

Playwright tests that drive the Window UI in Chromium against a running stack, with test
endpoints that report over REST and TCP (`support/endpoint-device.ts`). Each test creates fresh
endpoint UUIDs, so runs can share a stack.

## End-to-end tests

`tests/*.spec.ts` cover threat detection and elimination, endpoint state, on-demand scans, the
malicious list, and the TCP channel's edge cases (`tcp-protocol.spec.ts`: bad and oversized frames,
frames split across writes, hanging up right after a report, resend on reconnect, replaced
connections). Run them against the Docker stack with the simulator **off**, so the test endpoints
stay on the first page:

```bash
docker compose up -d --build
```

```bash
npm run install-browsers -w @window/e2e
```

```bash
npm run test:e2e
```

| Variable                        | Default                 | Purpose                    |
| ------------------------------- | ----------------------- | -------------------------- |
| `E2E_BASE_URL`                  | `http://localhost:8080` | The UI under test          |
| `E2E_TCP_HOST` / `E2E_TCP_PORT` | `localhost` / `4000`    | tcp-commander's TCP server |

The global setup warns when 10 or more endpoints were seen in the last 30 s: on a stack that busy,
a test's endpoint can be pushed off the first page and the test times out.

A failed run leaves a trace and a screenshot in `test-results/`; `npm run test:e2e:ui -w @window/e2e`
opens the interactive runner. When another agent or run uses the same checkout, give yours its own
output directory (`npx playwright test --output <dir>`).

## Client performance

[`perf/ui.perf.ts`](perf/ui.perf.ts) (own config `playwright.perf.config.ts`, one worker) measures
what the UI costs the browser, against the same running stack (simulator off), with the production
build served on :8080. It is not part of `npm test` or `test:e2e`, and should not run alongside
other browser or load work, because it measures CPU.

```bash
npm run test:perf
```

Each phase (loading the app, 30 s of refreshes on a 100-row list, opening and paging the threats
dialog of an endpoint with `PERF_THREATS` threats, default 1,000) reports main-thread CPU (busy
time, script, style, layout), long tasks, frame times (fps, p95 and worst frame), JS heap after a
garbage collection, DOM nodes and listeners, and network (requests, failures, bytes, slowest
request); the page load also reports TTFB, FCP, LCP and CLS. While polling, every refresh changes
every row (rewritten in the network layer), which is the worst case. Results print as a table and
are attached as `perf.json` to the HTML report in `perf-report/`. Budgets in the spec are soft
assertions: a run reports every phase and fails if any budget was exceeded.

`PERF_CPU_THROTTLE=4` emulates a CPU four times slower. The run adds `PERF_THREATS` hashes marked
`perf-test` to the malicious list and removes them at the end; the seeded endpoint stays. Chromium
only (it reads the DevTools protocol). `PerfProbe` ([`perf/probe.ts`](perf/probe.ts)) can measure
any other flow: attach it to a page before navigating, then wrap steps in `measure`.
