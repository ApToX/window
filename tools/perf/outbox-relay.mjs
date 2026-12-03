#!/usr/bin/env node
/**
 * Benchmark of the transactional outbox relay against a real Postgres. It drives the real
 * OutboxRelay of the built @window/database with a publish that confirms at once, so only the
 * database work is measured. One run prints one JSON line:
 *
 * - drain: rows/s and WAL bytes per row while one relay drains a backlog of BACKLOG rows.
 * - steady: WRITE_RATE business transactions/s for STEADY_S seconds, each enqueueing 3 rows and
 *   nudging the relay, as state-manager does per scan; the transactions' latency (BEGIN to
 *   COMMIT) and the WAL bytes per row of the whole phase.
 * - size: the outbox heap and index sizes and live/dead tuples once the steady phase is drained.
 * - claim: EXPLAIN (ANALYZE, BUFFERS) of the relay's own claim query (captured from a pass) with
 *   CLAIM_BACKLOGS unpublished rows waiting, after a VACUUM ANALYZE: median and p95 time, buffers,
 *   and whether the plan sorts or uses the unpublished-row index.
 * - purgePassMs: one relay pass over an empty outbox that runs the periodic published-row purge.
 *
 * STANDING published rows (published_at spread over the last 25 h, oldest first) are present from
 * the start, to model the rows a relay that keeps published rows carries in steady state.
 *
 *   POSTGRES_SERVER_URL=postgres://window:window@localhost:5432/window node tools/perf/outbox-relay.mjs
 *   STANDING=500000 BACKLOG=100000 node tools/perf/outbox-relay.mjs
 *
 * OUTBOX_DIST points at another build of the library (a copy of libs/database/dist), to compare
 * two versions in one session. Each run creates and drops its own database.
 */
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const env = (name, fallback) => Number(process.env[name] ?? fallback);
const SERVER_URL =
  process.env.POSTGRES_SERVER_URL ?? 'postgres://window:window@localhost:5432/window';
const BACKLOG = env('BACKLOG', 100_000);
const STANDING = env('STANDING', 0);
const WRITE_RATE = env('WRITE_RATE', 100);
const STEADY_S = env('STEADY_S', 20);
const CLAIM_SAMPLES = 20;
const CLAIM_BACKLOGS = (process.env.CLAIM_BACKLOGS ?? '50,1000,20000,100000')
  .split(',')
  .map(Number);

const dist = process.env.OUTBOX_DIST;
const lib = await import(dist ? pathToFileURL(resolve(dist, 'index.js')).href : '@window/database');
const testing = await import(
  dist ? pathToFileURL(resolve(dist, 'testing.js')).href : '@window/database/testing'
);

// A scan.persisted of 5 files, the middle of what the load tests report.
const payload = {
  scanId: '00000000-0000-4000-8000-000000000000',
  endpointUuid: '00000000-0000-4000-8000-000000000001',
  hashes: Array.from({ length: 5 }, (_, i) => String(i).repeat(64)),
};
const payloadJson = JSON.stringify(payload);

const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};
const sleep = (ms) => new Promise((done) => setTimeout(done, Math.max(0, ms)));

const { db, drop } = await testing.createServerDatabase(SERVER_URL, 4);
const scalar = async (sql, params) => Object.values((await db.query(sql, params)).rows[0])[0];
const walLsn = () => scalar('SELECT pg_current_wal_lsn()::text');
const walBytesSince = (lsn) =>
  scalar('SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), $1::pg_lsn)::bigint', [lsn]).then(Number);

try {
  await lib.migrate(db, 'svc', [lib.outboxMigration('svc')]);
  if (STANDING > 0) {
    await db.query(
      `INSERT INTO svc.outbox (message_id, routing_key, payload, created_at, published_at)
       SELECT gen_random_uuid(), 'scan.persisted', $1::jsonb, at, at
         FROM (SELECT now() - interval '25 hours' + (i::float8 / $2) * interval '25 hours' AS at
                 FROM generate_series(1, $2::int) i) s`,
      [payloadJson, STANDING],
    );
  }
  await db.query(
    `INSERT INTO svc.outbox (message_id, routing_key, payload)
     SELECT gen_random_uuid(), 'scan.persisted', $1::jsonb FROM generate_series(1, $2::int)`,
    [payloadJson, BACKLOG],
  );
  await db.query('VACUUM ANALYZE svc.outbox');
  await db.query('CHECKPOINT');

  let published = 0;
  const publish = async () => {
    published += 1;
  };

  // Drain: relayBatch in a loop, as drain() does, without its periodic purge.
  const drainRelay = new lib.OutboxRelay(db, 'svc', publish);
  let lsn = await walLsn();
  let started = performance.now();
  while ((await drainRelay.relayBatch()) === 100);
  const drainMs = performance.now() - started;
  const drain = {
    rows: published,
    rowsPerS: Math.round(published / (drainMs / 1000)),
    walBytesPerRow: Math.round((await walBytesSince(lsn)) / published),
  };

  // Steady: the purge is pushed an hour ahead, as it is between two hourly purges.
  published = 0;
  const steadyRelay = new lib.OutboxRelay(db, 'svc', publish);
  steadyRelay.lastPurgeAt = Date.now();
  steadyRelay.start();
  const latencies = [];
  lsn = await walLsn();
  started = performance.now();
  const transactions = WRITE_RATE * STEADY_S;
  for (let i = 0; i < transactions; i += 1) {
    await sleep(started + (i * 1000) / WRITE_RATE - performance.now());
    const begin = performance.now();
    await db.transaction(async (tx) => {
      for (let row = 0; row < 3; row += 1) {
        await lib.enqueue(tx, 'svc', 'scan.persisted', payload);
      }
    });
    latencies.push(performance.now() - begin);
    steadyRelay.nudge();
  }
  await steadyRelay.stop();
  while ((await steadyRelay.relayBatch()) === 100);
  const steady = {
    rows: published,
    txP50Ms: +quantile(latencies, 0.5).toFixed(3),
    txP95Ms: +quantile(latencies, 0.95).toFixed(3),
    txP99Ms: +quantile(latencies, 0.99).toFixed(3),
    walBytesPerRow: Math.round((await walBytesSince(lsn)) / published),
  };

  const { rows: sizeRows } = await db.query(
    `SELECT pg_relation_size('svc.outbox')::bigint AS heap,
            pg_relation_size('svc.outbox_pkey')::bigint AS pkey,
            pg_relation_size('svc.outbox_unpublished_idx')::bigint AS unpublished_idx,
            n_live_tup::bigint AS live, n_dead_tup::bigint AS dead
       FROM pg_stat_user_tables WHERE relid = 'svc.outbox'::regclass`,
  );
  const size = Object.fromEntries(Object.entries(sizeRows[0]).map(([k, v]) => [k, Number(v)]));

  // The relay's own claim query, captured from one pass, so each build is measured with its SQL.
  let claimSql;
  const spied = {
    query: (sql, params) => db.query(sql, params),
    transaction: (work) =>
      db.transaction((tx) =>
        work({
          query: (sql, params) => {
            if (sql.includes('SKIP LOCKED')) claimSql ??= sql;
            return tx.query(sql, params);
          },
        }),
      ),
  };
  await new lib.OutboxRelay(spied, 'svc', publish).relayBatch();

  const claimAt = async (waiting) => {
    await db.query('DELETE FROM svc.outbox WHERE published_at IS NULL');
    await db.query(
      `INSERT INTO svc.outbox (message_id, routing_key, payload)
       SELECT gen_random_uuid(), 'scan.persisted', $1::jsonb FROM generate_series(1, $2::int)`,
      [payloadJson, waiting],
    );
    await db.query('VACUUM ANALYZE svc.outbox');
    const times = [];
    let plan;
    for (let i = 0; i < CLAIM_SAMPLES; i += 1) {
      await db
        .transaction(async (tx) => {
          const { rows } = await tx.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${claimSql}`,
            [100],
          );
          [plan] = rows[0]['QUERY PLAN'];
          times.push(plan['Execution Time']);
          throw Object.assign(new Error('rollback'), { rollback: true });
        })
        .catch((error) => {
          if (!error.rollback) throw error;
        });
    }
    const shape = JSON.stringify(plan.Plan);
    return {
      waiting,
      ms: +quantile(times, 0.5).toFixed(3),
      p95Ms: +quantile(times, 0.95).toFixed(3),
      buffers: plan.Plan['Shared Hit Blocks'] + plan.Plan['Shared Read Blocks'],
      sort: shape.includes('"Sort"'),
      index: shape.includes('outbox_unpublished_idx'),
    };
  };
  const claim = [];
  for (const waiting of CLAIM_BACKLOGS) claim.push(await claimAt(waiting));
  await db.query('DELETE FROM svc.outbox WHERE published_at IS NULL');

  // One relay pass over an empty outbox whose periodic purge is due.
  const purgeRelay = new lib.OutboxRelay(db, 'svc', publish);
  started = performance.now();
  await purgeRelay.drain();
  const purgePassMs = +(performance.now() - started).toFixed(1);

  console.log(
    JSON.stringify({
      standing: STANDING,
      backlog: BACKLOG,
      drain,
      steady,
      size,
      claim,
      purgePassMs,
    }),
  );
} finally {
  await drop();
}
