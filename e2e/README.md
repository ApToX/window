# e2e

Playwright tests that drive the Window UI in Chromium against a running stack, with test
endpoints that report over REST and TCP (`helpers/endpoint-device.ts`). Each test creates fresh
endpoint UUIDs, so runs can share a stack.

## Project structure

Organized after [E2E Tests Project Structure Organizing](https://medium.com/jagaad/e2e-tests-project-structure-organizing-c1b688e852a5):
every kind of information has one folder, and specs only combine pages, helpers and data.

```text
e2e/
├── specs/                      one feature per file: what is tested, in user terms
├── pages/                      one page object per page: locators (built from selectors) and user actions
├── helpers/                    code shared by specs: API client, TCP endpoint device, time, random data
├── object-repository/          constants, never logic
│   ├── application-content/    text the tests expect the app to show (per page, plus TCP error messages)
│   ├── selectors/              how each page's elements are found: accessible names, per page
│   └── test-data/              inputs the tests use: seeded hashes, URLs
├── perf/                       client performance runs (own config; layout below)
├── global-setup.ts
└── playwright.config.ts
```

- **`specs/` is the article's `fixtures/`.** In TestCafe a fixture is a suite; in Playwright
  "fixtures" are `test.extend` setup objects, so the suites folder is named `specs/` to avoid the
  clash.
- **Selectors are accessible names, not CSS.** Page objects pair them with an ARIA role
  (`getByRole('button', { name: SELECTORS.REFRESH_BUTTON })`), so tests find elements as a user or a
  screen reader does. Names that depend on the row (`Scan <uuid>`, `Show 1 threat`) are small
  functions in the selectors file.
- **Page objects expose locators and actions** (`requestScan`, `openThreats`, `add`) plus an
  `isDisplayed` check; other assertions stay in the specs, where they say what the test proves.
- File names are kebab-case with a role suffix: `endpoints-page.ts`,
  `endpoints-page-selectors.ts`, `endpoints-page-content.ts`. Constants are `UPPER_SNAKE` objects.

## End-to-end tests

`specs/*.spec.ts` cover threat detection and elimination, endpoint state, on-demand scans, the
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

[`perf/specs/`](perf/specs) (own config `playwright.perf.config.ts`, one worker) measures
what the UI costs the browser, against the same running stack (simulator off), with the production
build served on :8080. It is not part of `npm test` or `test:e2e`, and should not run alongside
other browser or load work, because it measures CPU.

```bash
npm run test:perf
```

Perf runs **must** use a stack with the gateway's rate limits off:
`SCAN_RESULTS_RATE_LIMIT=0 UI_WRITE_RATE_LIMIT=0 docker compose up -d --build`. Seeding and
removing `PERF_THREATS` hashes (1,000 by default) is 2,000 UI writes from one address; at the
default `UI_WRITE_RATE_LIMIT` the helpers wait out each `429` (`Retry-After`), and the run times
out. The functional e2e suite stays well under both limits.

```text
perf/
├── config/
│   ├── thresholds.ts          budgets, with the reason for each, and expectWithinBudget
│   └── profiles.ts            device, CPU throttling, polling duration, threats to seed
├── metrics/
│   ├── web-vitals.ts          in-page PerformanceObserver collector: long tasks, frames, LCP, CLS
│   ├── resource-monitor.ts    DevTools protocol: CPU time, heap, DOM nodes, network
│   └── perf-probe.ts          measure(), report building, and the `probe` test fixture
└── specs/                     grouped by journey type
    ├── cold-load/             uncached first load of the app
    └── interaction/           polling the endpoint list (100 rows) and the malicious-hashes list, the threats dialog
```

Pages, helpers and test data are shared with the end-to-end tests (`pages/`, `helpers/`,
`object-repository/`); perf-only setup (seeding threats, rewriting rows on refresh) is in
`helpers/perf-setup.ts`. Specs take a `probe` fixture, which attaches before the first navigation
and prints and attaches the phases when the test ends.

Each phase (loading the app, 30 s of refreshes on a 100-row list, opening and paging the threats
dialog of an endpoint with `PERF_THREATS` threats, default 1,000) reports main-thread CPU (busy
time, script, style, layout), long tasks, frame times (fps, p95 and worst frame), JS heap after a
garbage collection, DOM nodes and listeners, and network (requests, failures, bytes, slowest
request); the page load also reports TTFB, FCP, LCP and CLS. The 100-row list is polled three
ways, rewritten in the network layer: every refresh changes every row (the worst case), changes 3
rows, or changes none. The open threats dialog is polled two ways: 25 threats with every list row
changing, and 100 threats with 3 list rows changing. It needs at least 100 endpoints on the stack. Results print as a table and
are attached as `perf.json` to the HTML report in `perf-report/`. Budgets (`config/thresholds.ts`)
are soft assertions: a run reports every phase and fails if any budget was exceeded.

`PERF_CPU_THROTTLE=4` emulates a CPU four times slower; `PERF_POLLING_MS` sets the polling
window (30 s by default; 95 s covers three of the UI's 30 s clock ticks). The run adds
`PERF_THREATS` hashes marked `perf-test` to the malicious list and removes them at the end; the
seeded endpoint stays. Chromium only (it reads the DevTools protocol). To measure another flow, add a spec that imports `test` from
[`perf/metrics/perf-probe.ts`](perf/metrics/perf-probe.ts) and wraps each step in
`probe.measure`.
