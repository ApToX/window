# @window/database

Postgres access for the services that own data (state-manager, hash-analyzer, tcp-commander): a
small `Database` interface, a per-schema migrator, the transactional outbox, and an in-process
Postgres for tests.

Design context: [docs/architecture.md § 8](../../docs/architecture.md#8-data-model-and-contracts) ·
[ADR-003](../../docs/adr/0003-at-least-once-delivery-with-outbox.md),
[ADR-004](../../docs/adr/0004-one-postgres-schema-per-service.md).

## Build and test

```bash
npm run build -w @window/database
```

```bash
npm test -w @window/database
```

Tests need no Docker: they run on PGlite (Postgres compiled to WebAssembly). The lib is built on
`npm install`; rebuild it with `npm run build:libs` after editing.

Dependencies: `pg`. `@electric-sql/pglite` is a dev dependency, used only by `@window/database/testing`.

## Usage

```ts
import { PgDatabase, migrate, outboxMigration, enqueue, OutboxRelay } from '@window/database';

const db = new PgDatabase(process.env.DATABASE_URL!); // pool of 10
await migrate(db, 'state', [outboxMigration('state'), { id: '001-tables', sql: '...' }]);

await db.transaction(async (tx) => {
  await tx.query('INSERT INTO state.scans ...', [/* params */]);
  await enqueue(tx, 'state', 'scan.persisted', payload); // published only if this commits
});

const relay = new OutboxRelay(db, 'state', (key, payload, id) =>
  bus.publishRaw(key, payload, { messageId: id }),
);
relay.start(); // polls every 1 s; call relay.nudge() after a commit to publish sooner
```

Tests:

```ts
import { createInProcessDatabase } from '@window/database/testing';
const db = await createInProcessDatabase(); // same Database interface, in process
```

| Export | Notes |
| --- | --- |
| `Database`, `Queryable`, `QueryResult` | The slice of Postgres the services use: `query`, `transaction`, `close` |
| `PgDatabase(url, {maxConnections = 10, connectTimeoutMs = 10_000, queryTimeoutMs = 30_000, logger = console})` (any `Pick<Console, 'warn'>`, e.g. Nest's `Logger`; `queryTimeoutMs: 0` turns the timeouts off, for migrations) | `pg.Pool` implementation. `transaction` runs BEGIN, COMMIT or ROLLBACK on one client; a connection Postgres drops is logged and discarded, never a crash, and a transaction it breaks rejects with the server's own error (e.g. `57P01`). A statement running longer than `queryTimeoutMs` is cancelled by the server (`statement_timeout`, SQLSTATE `57014`); a server that does not answer at all fails the query 5 s later (`query_timeout`, `Query read timeout`), and that connection is destroyed rather than rolled back. Both count as unavailable. A `tx` used after its transaction ended throws. `close()` may be called more than once |
| `migrate(db, schema, migrations, {lockTimeoutMs = 600_000, tableLockTimeoutMs = 15_000})` | Applies pending migrations; returns the ids it applied. Throws if ids are not strictly increasing, after waiting `lockTimeoutMs` for another instance's migration, or when a migration statement waits `tableLockTimeoutMs` for a table lock (`55P03`; a DDL statement waiting for its lock would queue every query on that table). Runs with `statement_timeout` off; the services migrate on their own one-connection `PgDatabase` with `queryTimeoutMs: 0` |
| `Migration` | `{id, sql}`. The id sorts, and is never renamed once shipped |
| `outboxMigration(schema)` | Creates `<schema>.outbox` (id `000-outbox`) |
| `enqueue(tx, schema, routingKey, payload, messageId?)` | Writes an outbox row in the caller's transaction. A payload JSON cannot represent (`undefined`, a function) throws `TypeError` |
| `OutboxRelay(db, schema, publish, {intervalMs, batchSize, publishTimeoutMs, logger})` | Defaults: 1000 ms, 100 rows, 10 s. `publish` must settle; a publish still pending after `publishTimeoutMs` fails its row, which is retried |
| `isPermanentDbError(error)` (`errors.ts`) | True for SQLSTATE classes 22 (data) and 23 (constraint), including inside `cause` or `AggregateError`. Consumers park these |
| `isDbUnavailable(error)` (`errors.ts`) | True when Postgres is down, restarting, full or unreachable (class 08 except 08P01, class 53 except 53200 and 53400, 57014 (our `statement_timeout`), 57P01–57P03, network errors, node-postgres' uncoded connection errors), including inside `cause` or `AggregateError`. Passed to `MessageBus` as `isDependencyOutage` (ADR-009) |
| `isQueryReadTimeout(error)` (`errors.ts`) | True for node-postgres' client-side `Query read timeout`, also when wrapped |
| `createDatabasePing(db, timeoutMs = 2_000)` (`health.ts`) | For readiness checks: runs `SELECT 1` and rejects with `SELECT 1 timed out after <ms> ms` once `timeoutMs` passes without an answer. Callers share the query in flight, so probes against a stuck pool do not queue one more each; the pool's `query_timeout` ends that query |
| `assertIdentifier(name)` | Guards schema names, which are interpolated into SQL |
| `createInProcessDatabase()` (`/testing`) | PGlite-backed `Database` |
| `createServerDatabase(url)`, `POSTGRES_SERVER_URL` (`/testing`) | `{db, drop}`: a throwaway database on a real Postgres, for concurrency tests PGlite cannot run (one connection) |

## Design

**One schema per service** ([ADR-004](../../docs/adr/0004-one-postgres-schema-per-service.md)). Each service passes its own schema (`state`, `intel`,
`commander`) and never touches another. Moving to one database per service later is a change of
`DATABASE_URL` only. Schema names cannot be SQL parameters, so `assertIdentifier` allows only
`[a-z_][a-z0-9_]{0,62}` (Postgres truncates names past 63 bytes).

**Migrations** run in **one transaction** under a Postgres advisory lock keyed by schema. Instances
that start together migrate once; the others wait (up to `lockTimeoutMs`, then fail so the
container restarts), then find nothing to do. Migration ids must be strictly increasing. Applied ids are
recorded in `<schema>.schema_migrations`. The services run `migrate` inside an async Nest provider,
so nothing that injects the database exists before the schema is up to date.

**Transactional outbox** (fixes the dual-write problem). `enqueue` writes the event in the same
transaction as the data, so it exists only if the data was committed. `OutboxRelay` then moves it
to RabbitMQ:

- It claims a batch with `SELECT … FOR UPDATE SKIP LOCKED`, in id order. Several instances relay
  side by side without publishing the same row twice at the same time.
- It sends every row of the batch, then waits for all their confirms together. It deletes the
  confirmed rows in the same transaction, even when another row of the batch fails; unconfirmed
  rows are retried on the next pass, possibly after later rows, so consumers must not rely on
  order.
- Each publish is raced against `publishTimeoutMs` (10 s), so a `Publish` that never settles cannot
  hold the batch's row locks and its connection forever. `MessageBus` already times out at 5 s;
  this is the backstop.
- A crash after publishing and before deleting republishes the row. That is at least once, which is
  why every consumer is idempotent.
- It keeps relaying while full batches come back. `nudge()` asks for a pass now. Passes never
  overlap within one instance, and a nudge during a pass schedules one more.
- `stop()` (also `onModuleDestroy`) lets the running pass finish its current batch and resolves
  once it ends. Nudges after it are ignored, so no pass touches the pool after shutdown; rows
  committed meanwhile stay in the outbox. Another running instance relays them on its next pass,
  or this one after its next `start()`.
- Earlier versions marked published rows (`published_at`) and kept them for 24 h. Once an hour
  the relay deletes rows still marked that way, so an old instance running beside a new one during
  a rolling deploy leaves nothing behind. The claim skips them, so they are never published again.

**Same SQL in tests and production.** `createInProcessDatabase` runs PGlite behind the same interface. It
smooths over two differences: parameterless SQL goes through `exec`, so multi-statement migrations
work, and `rowCount` falls back to `rows.length` for SELECTs.

## Data

| Table | Created by | Columns |
| --- | --- | --- |
| `<schema>.schema_migrations` | `migrate` | `id` PK, `applied_at` |
| `<schema>.outbox` | `outboxMigration` | `id` bigserial PK, `message_id` uuid, `routing_key`, `payload` jsonb, `created_at`, `published_at` (set only by earlier versions; rows are deleted once relayed). Partial index on `published_at IS NULL` |

state-manager and tcp-commander (for `scan.requested`, atomic with the stored command) use the
outbox. hash-analyzer and tcp-commander's other events are published directly, with confirm, before
acknowledging, because they have no data write that must be atomic with the event.

## Performance

- **Pool of 10 connections per instance.** A relay pass holds one connection for the whole batch,
  because publishing happens inside the claiming transaction.
- **Relay latency:** close to zero when consumers nudge after a commit, otherwise up to
  `intervalMs` (1 s). Throughput is bounded by about one confirm round trip per 100-row batch,
  since the batch's publishes are in flight together.
- **A confirm timeout fails the whole batch.** The batch's 5 s publish timeouts start together, so
  a broker slower than that rejects all 100 rows, though it may have stored them. The next pass
  sends them again: up to 100 duplicates, harmless to idempotent consumers but extra load on a
  broker that is already slow.
- **One write per published row.** Deleting the confirmed rows, rather than marking them and
  deleting them a day later, keeps the outbox as small as its backlog: no standing day of published
  rows for the claim, autovacuum and the WAL to carry.
- **The hourly purge of marked rows deletes in chunks** of 10 batches (1000 rows) per `DELETE`,
  walking the primary key, at most 10 chunks per pass so publishing is not held up; what is left is
  purged on the next pass.
- **Known inefficiency** ([architecture § 12.2](../../docs/architecture.md#122-known-limitations-and-risks), item 11): state-manager nudges after writes that enqueue
  nothing, which costs empty passes under heavy, mostly clean traffic.

## Tests

| Level | Files | Covers |
| --- | --- | --- |
| Unit | `src/errors.spec.ts`, `src/database.spec.ts`, `src/health.spec.ts` | `isPermanentDbError`, `isDbUnavailable`; identifier length cap; `close()` twice; the readiness ping times out and shares its query |
| Integration | `test/outbox.int-spec.ts` | Migrations applied once; nothing published from a rolled-back transaction; committed messages published in order, once; a confirmed row is deleted; partial failure keeps what failed and deletes what succeeded, a synchronous throw included; a batch is sent before any confirm is awaited; a publish that never settles times out and its row stays; rows marked published by an earlier version are never published again and are purged in chunks, at most 10 per pass; unserializable payloads throw; unsorted or duplicate migration ids are refused |
| Integration, real Postgres (only with `POSTGRES_SERVER_URL`) | `test/outbox-concurrency.int-spec.ts`, `test/connection-loss.int-spec.ts`, `test/pg-database.int-spec.ts` | Several relays publish each row once and leave the outbox empty; the pool survives a Postgres restart and classifies an unreachable server as unavailable; concurrent `migrate` runs once; the migration lock wait times out; plain rollback; a leaked `tx` throws; the query timeout cancels a stuck query; `drop()` drops even when `close()` fails |
