# web

The Window UI: a React single-page app (MUI, TanStack Query, built with Vite) that talks only to
api-gateway's `/api`. It opens on a home page that explains the flow (report, analyse, eliminate, monitor)
and links to the two tabs. The Endpoints tab shows a sortable, paginated endpoint table with state,
last seen, next expected time, threats count and last communication type. Clicking a threats count opens the
detected hashes with their elimination status. The UI also requests on-demand scans and manages
the known-malicious hash list.

System-wide design: [docs/architecture.md § 9](../../docs/architecture.md#9-web-app).

## Run

From the repository root:

| Goal | Command |
| --- | --- |
| Whole stack in Docker | `docker compose up --build`, then open http://localhost:8080 |
| Dev server with hot reload | `npm run dev:frontend` (http://localhost:5173), with the backend running (`npm run dev:backend` or Docker) |
| Production build | `npm run build -w @window/web` (type-check, then `vite build` into `dist/`) |
| Preview the build | `npm run preview -w @window/web` |
| Docker image | `docker build -f apps/web/Dockerfile .` |

The browser always stays on one origin, so there is no CORS in practice. In development, Vite
proxies `/api` to `API_URL` (default `http://localhost:3000`). In Docker, nginx proxies `/api/` to
`api-gateway:3000` and allows bodies up to 2 MB, matching the gateway. It looks the gateway up again every 10 s through the container's DNS server, so a recreated gateway is reached at its new address. Other paths fall back to
`index.html`. nginx also sends security headers (a CSP allowing only same-origin resources, plus
inline styles for Emotion; no framing; `nosniff`; no referrer) and cache headers: fingerprinted
`/assets/` are immutable, everything else is revalidated so a deploy is picked up.

Each page has its own path (`/endpoints`, `/hashes`; the History API, no router library), so
Back, reload and links open it. nginx and Vite serve `index.html` for these paths.

## Architecture

```text
src/
├── main.tsx
├── app/                        App shell (header, tabs), AppProviders, MUI theme, light/dark toggle
├── features/
│   ├── home/                   HomePage (landing page)
│   ├── endpoints/              api.ts, hooks.ts (useEndpoints, useThreats, useRequestScan),
│   │                           EndpointsPage, components/ (EndpointsTable, ThreatsDialog, state and
│   │                           elimination chips)
│   └── malicious-hashes/       api.ts, hooks.ts (useMaliciousHashes, useAddMaliciousHash,
│                               useRemoveMaliciousHash), MaliciousHashesPage, components/ (table,
│                               AddHashDialog)
├── shared/
│   ├── api/                    http.ts (request, ApiError), query-client.ts (createQueryClient, REFRESH_INTERVAL_MS)
│   ├── components/             ConfirmDialog, CopyButton, LazyTooltip, PageHeader, QueryError,
│   │                           RefreshButton, RelativeTime
│   ├── notifications/          NotificationsProvider + useNotify (snackbars)
│   └── format.ts, styles.ts    date and relative-time formatting, monospace style
└── test/                       render helper with providers
```

Rules that keep it modular:

- Features import only from `shared/`, never from each other or from `app/`.
- Each feature has the same split: `api.ts` for HTTP, `hooks.ts` for queries and mutations, a
  page, and `components/`.
- Types come from `@window/contracts`, the same definitions the backend uses.

## Design

**Server state lives only in TanStack Query.** Query keys are built per feature (`endpointKeys`,
`maliciousHashKeys`). Lists use `keepPreviousData`, so the current rows stay on screen while the
next page or sort order loads.

**Sorting and pagination happen on the server.** The table passes `page`, `pageSize`, `sortBy` and
`sortDir` through; the default is 20 rows sorted by last seen, newest first. Sorting by state means
by severity (active, unstable, inactive). The threats dialog pages the same way (`page`, `pageSize`,
25 rows by default, ordered by hash).

**Freshness by polling.** Queries refetch every 10 s (`REFRESH_INTERVAL_MS`) and are considered
fresh for 5 s. Endpoint state and elimination results therefore stay current without a websocket.
The Refresh button refetches at once.

**On-demand scan feedback** comes from the synchronous response. The UI says "scan sent" when the
endpoint is connected, "queued until it connects" when it is not, and "already waiting" when
`alreadyPending` is true.

**Errors are shown, not swallowed.** `request` turns any non-2xx response into `ApiError`, with
Nest's validation messages joined into one line, and a request unanswered after 15 s into
`RequestTimeoutError`. Pages show `QueryError` with a retry button, or, when a refresh fails while
older data is on screen, a warning saying how old it is. Mutations report through snackbars from
the hooks' own callbacks, so a message still appears after its dialog closed. Adding or removing a
hash invalidates the list.

**Nulls are meaningful.** `threatsCount: null` means the last report is still being analysed, and
`nextExpectedAt: null` (shown as "—") means the endpoint has not said yet.

## Data

No persistent client storage beyond the light/dark preference. All data comes from:

| Call | Used by |
| --- | --- |
| `GET /api/endpoints?page&pageSize&sortBy&sortDir` | Endpoints table |
| `GET /api/endpoints/:uuid/threats?page&pageSize` | Threats dialog |
| `POST /api/endpoints/:uuid/scan` | Scan action |
| `GET/POST/DELETE /api/malicious-hashes[/:hash]` | Malicious hashes tab |

## Performance

- **Static files**, served by nginx or a CDN; they scale freely.
- **Code splitting:** MUI and Emotion go in a `mui` chunk and other libraries in a `vendor` chunk.
  Both change less often than the app, so browsers keep them cached across releases.
- **Server load from polling** is one list query per open tab every 10 s, plus the threats query
  while the dialog is open. With many viewers, raise the interval or push updates instead (SSE or a
  websocket).
- **Pages are small.** Page sizes are capped by the API (100 endpoints, 500 hashes), so rendering
  cost does not grow with the fleet.

## Tests

```bash
npm test -w @window/web
```

Unit and component tests (Vitest, jsdom, Testing Library) with a mocked API: the app shell, the
endpoints page (sorting, threats dialog, scan requests, pending analysis, error and retry), the malicious-hashes page, the
HTTP client and formatting. The UI against the real stack is covered by Playwright in
[`e2e/`](../../e2e).
