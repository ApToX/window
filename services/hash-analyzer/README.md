# hash-analyzer

Keeps the dynamic list of known-malicious file hashes and gives verdicts. For each persisted scan
it returns the hashes that are on the list. Postgres is the source of truth. Each instance holds
the whole list in memory, so a verdict is a lookup in a `Set` with no database round trip.

System-wide design: [docs/architecture.md](../../docs/architecture.md) ·
reasoning: [the malicious list cache](../../docs/architecture.md#63-the-malicious-list-cache-in-hash-analyzer),
[known limitation 12](../../docs/architecture.md#122-known-limitations-and-risks).

## Run

From the repository root:

| Goal | Command |
| --- | --- |
| Whole stack in Docker | `docker compose up --build` |
| Several instances | `docker compose up --build --scale hash-analyzer=3` |
| Only this service on the host, watch mode | `npm run infra:up`, then `npm run dev -w services/hash-analyzer` |
| Production build | `npm run build -w services/hash-analyzer`, then `npm start -w services/hash-analyzer` |
| Docker image | `docker build --build-arg SERVICE=hash-analyzer .` |
| Stress test of the list at scale | `npm run stress` (see the root README) |

On the host, set `RABBITMQ_URL=amqp://window:window@localhost:5672`. The default URL logs in as
`guest`, and the Compose broker has no such user.

Startup order matters. First the `intel` schema is migrated. Then the list is loaded into memory
(`onModuleInit`). Consuming starts only after that, so no scan is ever analysed against an empty
list.

### Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3002` | Internal HTTP port |
| `DATABASE_URL` | `postgres://window:window@localhost:5432/window` | Postgres |
| `RABBITMQ_URL` | `amqp://localhost:5672` | Broker |
| `HASH_REFRESH_INTERVAL_MS` | `30000` | Fallback reload of the in-memory list, in case a broadcast was missed |

## Internal API

Called by api-gateway only.

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/malicious-hashes` | `page` (default 1), `pageSize` (1–500, default 50) → `Page<MaliciousHash>`, newest first |
| `POST` | `/malicious-hashes` | `{hash, description?}`. The hash is 32, 40, 56, 64, 96 or 128 hex characters (MD5 to SHA-512), any case, stored lowercase. The description is at most 500 characters (`MAX_HASH_DESCRIPTION_LENGTH`). Adding a hash that is already listed updates its description; an omitted, `null` or blank description keeps the stored one, so a description cannot be cleared. Returns `201` with the entry |
| `DELETE` | `/malicious-hashes/:hash` | `204`, or `404` when it is not listed or is not a hash (32–128 hex characters, so a listed hash of any length stays removable) |
| `GET` | `/health/live` | Liveness (terminus); checks no dependency |
| `GET` | `/health/ready` | Readiness (terminus): `503` while Postgres or RabbitMQ is unreachable or the RabbitMQ consumer channel is closed, within 2 s when Postgres does not answer; the Compose health check uses it |

`POST` and `DELETE` answer only after **this** instance has reloaded its list, so the change is in
effect here when the response arrives. If that reload fails after the change committed, it is
retried once. If it fails again, the request still succeeds and `hashes.updated` is still
broadcast; the failure is logged and this instance catches up on its next timed refresh.

## Messaging

| Consumes | From | Effect |
| --- | --- | --- |
| `scan.persisted` | queue `window.hash-analyzer` (competing) | Filter the hashes, publish `scan.analyzed` with the malicious ones |
| `hashes.updated` | exchange `window.broadcast`, one exclusive queue per instance | Reload the list |

| Publishes | When |
| --- | --- |
| `scan.analyzed` | For every persisted scan, with confirm, before the scan message is acknowledged. The message id is `analyzed:<scanId>` |
| `hashes.updated` | After an add or delete. It is non-persistent, because it is only a hint and the timer covers a lost one |

## Architecture

```text
src/
├── main.ts                     bootstrap
├── config/                     hashAnalyzerConfig
├── database/                   DatabaseModule (migrate, then expose), migrations + seed
├── messaging/                  MessageBus on window.hash-analyzer
├── malicious-hashes/           MaliciousHashesService (store, cache, reload), controller, zod request schemas
├── analysis/                   ScanAnalysisConsumer: scan.persisted → scan.analyzed
└── health/
```

## Design

**Stateless verdicts.** The consumer keeps nothing per scan. A redelivered `scan.persisted`
produces the same verdicts, and state-manager applies them once (`analyzed_at IS NULL`).

**The cache is reloaded from three triggers:** the instance's own change, the `hashes.updated`
broadcast from any instance, and the 30 s timer. All of them go through one single-flight
`reloadCache()`:

- At most one read runs, and at most one waits behind it.
- Reads never overlap. A read that started before a change can therefore never finish last and put
  back a list without the new hash.
- Callers that arrive while a read runs share the one queued read. A burst of changes costs two
  reads per instance, not one per change, and only one result set is in memory at a time.
- A failed read rejects only its own callers. The queued read still runs.

**Atomic swap.** A reload builds a new `Set` and replaces the old one in one assignment, so a
lookup never sees a partial list.

**A lost broadcast is not an error.** If publishing `hashes.updated` fails, the change is still
committed and served here. The other instances pick it up on their next timer reload.

**Not retroactive.** A hash added later does not re-check past scans (an open question).

## Data

Schema `intel`, migrated by `src/database/migrations.ts`.

| Table | Key | Columns |
| --- | --- | --- |
| `malicious_hashes` | `hash` (lowercase hex, `CHECK hash ~ '^[a-f0-9]{32,128}$'`) | `description`, `created_at` |
| `schema_migrations` | `id` | `applied_at` |

Migration `002-seed-malicious-hashes` seeds the EICAR test file (MD5, SHA-1 and SHA-256) and two
demo hashes. The endpoint simulator uses the same five, so its reports produce threats.

## Performance and scaling

- **Verdict cost** is O(hashes in the report): one `Set.has` per hash, with no I/O except publishing
  the result.
- **Scales horizontally** as competing consumers. Every instance holds a full copy of the list.
- **Memory:** about 105 MB of heap per million SHA-256 hashes. The stress test (1M hashes, three
  instances on Docker Desktop) measured 400–600 MB per container after a reload, and up to 1.3 GB
  during a burst of changes.
- **Reload cost grows with the list.** Each change is a full read on every instance. The changing
  instance reads twice: once for its own change, once for its own broadcast. The timer re-reads an
  unchanged list too. At 1M hashes a read takes 5–9 s, and building the `Set` blocks the event loop
  for 2–11 s, pausing verdicts and HTTP meanwhile. An add or delete then outlasts api-gateway's 10 s
  timeout: the change commits, but the UI gets `502`. Verdicts stay correct, and no message is
  lost. The read also runs under `PgDatabase`'s 30 s query timeout (`queryTimeoutMs`); a list large
  enough to exceed it fails every reload, so raise the timeout before that size (a follow-up).
- **Next steps** (no decision yet, [architecture § 12.2](../../docs/architecture.md#122-known-limitations-and-risks), item 12): a version number checked before each read
  (makes the timer nearly free), the version in the broadcast, answering a change without waiting
  for the reload, a bulk import endpoint, an incremental change log. Beyond a few million hashes:
  a Bloom filter in front of an indexed lookup, or sharding by hash prefix.
- **Staleness window** after a change: milliseconds normally, up to `HASH_REFRESH_INTERVAL_MS` if a
  broadcast is lost.

## Tests

```bash
npm test -w services/hash-analyzer
```

| Level | Files | Covers |
| --- | --- | --- |
| Unit | `src/**/*.spec.ts` | Single-flight reload ordering, the analysis consumer, request schema validation |
| Integration | `test/*.int-spec.ts` | PGlite: seeded matches regardless of case, add/remove take effect, picking up another instance's change, paging, reload on broadcast, surviving a failed broadcast |
| Stress | `tools/stress/hash-list.mjs` | 1M-hash list, change bursts, scans during reloads, cross-instance correctness. Not part of `npm test` |
