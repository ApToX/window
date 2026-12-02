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
| `GET` | `/health/ready` | Readiness (terminus): `503` while Postgres or RabbitMQ is unreachable or the RabbitMQ consumer channel is closed; the Compose health check uses it |

`POST` and `DELETE` apply the change to **this** instance's list as soon as it commits, then
broadcast `hashes.updated` and answer, so the change is in effect here when the response arrives.
They never wait for a full reload. Other instances apply it when the broadcast reaches them.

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

**The cache is reloaded from two triggers:** the `hashes.updated` broadcast from any instance
(including this one's own change), and the 30 s timer. Both go through one single-flight
`reloadCache()`:

- At most one read runs, and at most one waits behind it.
- Reads never overlap. A read that started before a change can therefore never finish last and put
  back a list without the new hash.
- Callers that arrive while a read runs share the one queued read. A burst of changes costs two
  reads per instance, not one per change, and only one read's rows are in memory at a time.
- A failed read rejects only its own callers. The queued read still runs.

**Atomic swap.** A reload builds a new `Set` and replaces the old one in one assignment, so a
lookup never sees a partial list.

**Own changes apply at once and survive reloads.** An add or delete is applied to the current
`Set` right after it commits, and recorded in a short change log with a sequence number. A reload
notes the latest sequence number before it opens its cursor. When it finishes, it drops the logged
changes up to that number (they committed before its snapshot, so the snapshot has them) and
re-applies the newer ones on top of the fresh `Set` before swapping it in, in the order their
commits were acknowledged. So a reload whose snapshot predates a change cannot undo it here, and
a failed reload leaves both the `Set` and the log as they were. The broadcast this instance gets
for its own change starts a read after the change, which prunes it from the log; until then the
log holds only the changes since the last completed read. If another instance changes the same
hash in between, this instance may keep its own version until that read completes.

**Batched read.** A reload reads the list through a cursor, 10,000 rows at a time, in one
transaction, so the list comes from one snapshot. Verdicts and HTTP run between batches: with 1M
hashes the longest event-loop pause during a reload is about 70 ms, where reading the whole result
at once paused it for about 710 ms (`tools/perf/hash-reload.mjs`, one process on Linux). The
price is a longer reload, about 2.3 s instead of 1.8 s, because the client and Postgres take turns.
An add or delete does not wait for it, but the other instances apply a change later: with 1M hashes
and 3 instances, all of them had it 6.5–7.7 s after the request at the median, against 5.4–5.8 s.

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
- **Reload cost grows with the list.** Each change is a full read on every instance, triggered by
  the broadcast. The timer re-reads an unchanged list too. At 1M hashes a read takes 5–9 s, the
  read is batched (see above), so the event loop pauses for about 85 ms at a time. An add or
  delete does not wait for a read. Verdicts stay correct, and no message is lost.
- **Next steps** (no decision yet, [architecture § 12.2](../../docs/architecture.md#122-known-limitations-and-risks), item 12): a version number checked before each read
  (makes the timer nearly free), the version in the broadcast, a bulk import endpoint, sending the
  change itself in the broadcast so other instances skip the full read. Beyond a few million hashes:
  a Bloom filter in front of an indexed lookup, or sharding by hash prefix.
- **Staleness window** after a change: none on the instance that made it. On the others, one full
  read after the broadcast arrives (milliseconds for a small list, seconds at 1M hashes), up to
  `HASH_REFRESH_INTERVAL_MS` if a broadcast is lost.

## Tests

```bash
npm test -w services/hash-analyzer
```

| Level | Files | Covers |
| --- | --- | --- |
| Unit | `src/**/*.spec.ts` | Single-flight reload ordering, own changes kept through reloads that miss them or fail, the analysis consumer, request schema validation |
| Integration | `test/*.int-spec.ts` | PGlite: seeded matches regardless of case, add/remove take effect without a full read, changes committed during a reload's older snapshot, picking up another instance's change, paging, reload on broadcast, surviving a failed broadcast |
| Stress | `tools/stress/hash-list.mjs` | 1M-hash list, change bursts, scans during reloads, cross-instance correctness. Not part of `npm test` |
| Perf | `tools/perf/hash-reload.mjs` | One reload against a real Postgres: event-loop delay, HTTP latency, peak memory, wall time, add/remove latency; A/B between builds. Not part of `npm test` |
