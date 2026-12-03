#!/usr/bin/env node
/**
 * A/B benchmark of hash-analyzer's malicious-list SQL on a real Postgres server. It compares the
 * `intel` schema without the last migration (A) to the schema with every migration (B), on the
 * same seeded rows, and reports:
 *
 * - the list page (`GET /malicious-hashes`) for the first, a middle and the last page at two page
 *   sizes: EXPLAIN (ANALYZE, BUFFERS) execution time and shared buffers hit/read;
 * - the page's `count(*)` on its own, so its share of the page time is visible;
 * - writes: one-row adds (the service's INSERT) and a bulk insert, with the WAL they write;
 * - how long the last migration takes at boot on the seeded rows (B only).
 *
 * The SQL is captured from MaliciousHashesService itself, so the benchmark follows the service.
 * Runs are interleaved A,B / B,A after one discarded warm-up; each comparison gives medians, p95,
 * min/max and a two-sided Mann-Whitney U p-value (normal approximation with tie correction).
 *
 * Use a throwaway server: it creates and drops databases named hli_*.
 *
 *   npm run build -w services/hash-analyzer
 *   POSTGRES_SERVER_URL=postgres://window:window@localhost:5433/window node tools/stress/hash-list-query.mjs
 *   LIST_SIZE=100000 RUNS=9 OUT=results.json ...
 */
import { writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate, PgDatabase } from '@window/database';
import { MIGRATIONS, SCHEMA } from '../../services/hash-analyzer/dist/database/migrations.js';
import { MaliciousHashesService } from '../../services/hash-analyzer/dist/malicious-hashes/malicious-hashes.service.js';

const env = process.env;
const SERVER_URL = env.POSTGRES_SERVER_URL;
const LIST_SIZE = Number(env.LIST_SIZE ?? 1_000_000);
const RUNS = Number(env.RUNS ?? 9);
const SINGLE_INSERTS = Number(env.SINGLE_INSERTS ?? 200);
const BULK_INSERT_ROWS = Number(env.BULK_INSERT_ROWS ?? 10_000);
const PAGE_SIZES = [25, 500];

if (!SERVER_URL) {
  throw new Error('Set POSTGRES_SERVER_URL to a throwaway Postgres server');
}

const urlFor = (database) => {
  const url = new URL(SERVER_URL);
  url.pathname = `/${database}`;
  return url.toString();
};

async function connect(database) {
  const client = new pg.Client({ connectionString: urlFor(database) });
  await client.connect();
  return client;
}

/** The SQL and parameters the service sends for `call`, without running them. */
async function captureSql(call) {
  const sent = [];
  const recorder = {
    query: async (sql, params) => {
      sent.push({ sql, params });
      return { rows: [], rowCount: 0 };
    },
  };
  const service = new MaliciousHashesService(recorder, {}, { publish: async () => {} });
  await call(service).catch(() => {});
  return sent[0];
}

// ---------------------------------------------------------------------------------------------
// Statistics
// ---------------------------------------------------------------------------------------------

function quantile(sorted, q) {
  const position = (sorted.length - 1) * q;
  const low = Math.floor(position);
  return sorted[low] + (sorted[Math.ceil(position)] - sorted[low]) * (position - low);
}

function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    median: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    min: sorted[0],
    max: sorted.at(-1),
  };
}

function normalCdf(z) {
  // Abramowitz-Stegun 7.1.26, accurate to about 1e-7.
  const t = 1 / (1 + 0.3275911 * Math.abs(z / Math.SQRT2));
  const poly =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-((z / Math.SQRT2) ** 2));
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

function mannWhitneyP(a, b) {
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort(
    (x, y) => x.v - y.v,
  );
  const ranks = new Array(all.length);
  let tieTerm = 0;
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j + 1 < all.length && all[j + 1].v === all[i].v) j++;
    for (let k = i; k <= j; k++) ranks[k] = (i + j) / 2 + 1;
    const ties = j - i + 1;
    tieTerm += ties ** 3 - ties;
    i = j + 1;
  }
  const n1 = a.length;
  const n2 = b.length;
  const rankSumA = all.reduce((sum, item, i) => (item.g === 0 ? sum + ranks[i] : sum), 0);
  const u = rankSumA - (n1 * (n1 + 1)) / 2;
  const n = n1 + n2;
  const variance = ((n1 * n2) / 12) * (n + 1 - tieTerm / (n * (n - 1)));
  if (variance === 0) return 1;
  const z = (Math.abs(u - (n1 * n2) / 2) - 0.5) / Math.sqrt(variance);
  return Math.min(1, 2 * (1 - normalCdf(Math.max(0, z))));
}

const results = [];

function report(metric, a, b) {
  const row = { metric, a: summary(a), b: summary(b), p: mannWhitneyP(a, b), rawA: a, rawB: b };
  row.change = row.b.median / row.a.median - 1;
  results.push(row);
  const fmt = (s) =>
    `${s.median.toFixed(3)} (p95 ${s.p95.toFixed(3)}, ${s.min.toFixed(3)}-${s.max.toFixed(3)})`;
  console.log(
    `${metric.padEnd(44)} A ${fmt(row.a)} | B ${fmt(row.b)} | ${(row.change * 100).toFixed(1)}% | p=${row.p.toPrecision(2)}`,
  );
}

/** Runs `measure(client)` once per variant as a warm-up, then RUNS times interleaved. */
async function compare(clients, measure) {
  for (const client of clients) await measure(client);
  const samples = [[], []];
  for (let run = 0; run < RUNS; run++) {
    const order = run % 2 === 0 ? [0, 1] : [1, 0];
    for (const variant of order) samples[variant].push(await measure(clients[variant]));
  }
  return samples;
}

// ---------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------

const admin = new pg.Client({ connectionString: SERVER_URL });
await admin.connect();
for (const name of ['hli_a', 'hli_b', 'hli_m', 'hli_seed']) {
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}

const baselineMigrations = MIGRATIONS.slice(0, -1);
const candidateMigration = MIGRATIONS.at(-1).id;
console.log(`A: migrations up to ${baselineMigrations.at(-1).id}; B adds ${candidateMigration}`);
console.log(`${LIST_SIZE} rows, ${RUNS} runs per variant after one warm-up`);

await admin.query('CREATE DATABASE hli_seed');
{
  const db = new PgDatabase(urlFor('hli_seed'), { maxConnections: 1 });
  await migrate(db, SCHEMA, baselineMigrations);
  // Hashes added over a year, at random times; a fixed seed keeps every run's rows the same.
  await db.query('SELECT setseed(0.42)');
  await db.query(
    `INSERT INTO intel.malicious_hashes (hash, description, created_at)
     SELECT encode(sha256(i::text::bytea), 'hex'), 'bench row ' || i,
            now() - random() * interval '365 days'
       FROM generate_series(1, $1) i`,
    [LIST_SIZE],
  );
  await db.query('VACUUM ANALYZE intel.malicious_hashes');
  await db.close();
}

async function cloneSeed(name) {
  await admin.query(`CREATE DATABASE ${name} TEMPLATE hli_seed`);
}

// Boot-time cost of the new migration: migrate() on a copy of the seeded baseline, RUNS times.
const migrationMs = [];
for (let run = 0; run <= RUNS; run++) {
  await cloneSeed('hli_m');
  const db = new PgDatabase(urlFor('hli_m'), { maxConnections: 1 });
  const started = performance.now();
  const applied = await migrate(db, SCHEMA, MIGRATIONS);
  const ms = performance.now() - started;
  await db.close();
  await admin.query('DROP DATABASE hli_m WITH (FORCE)');
  if (applied.join() !== candidateMigration) throw new Error(`Applied ${applied.join()}`);
  if (run > 0) migrationMs.push(ms);
}
console.log(`migrate() at boot, B (ms): ${JSON.stringify(summary(migrationMs))}`);

await cloneSeed('hli_a');
await cloneSeed('hli_b');
{
  const db = new PgDatabase(urlFor('hli_b'), { maxConnections: 1 });
  await migrate(db, SCHEMA, MIGRATIONS);
  await db.close();
}
const clients = [await connect('hli_a'), await connect('hli_b')];
for (const client of clients) await client.query('VACUUM ANALYZE intel.malicious_hashes');

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

const total = LIST_SIZE + 5;
const plans = {};

async function explain(client, sql, params) {
  const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
  return rows[0]['QUERY PLAN'][0];
}

/** Actual total time of the first plan node of `type`, depth first. */
function nodeMs(node, type) {
  if (node['Node Type'] === type) return node['Actual Total Time'];
  for (const child of node.Plans ?? []) {
    const ms = nodeMs(child, type);
    if (ms !== undefined) return ms;
  }
  return undefined;
}

function nodeTypes(node) {
  const name = node['Index Name']
    ? `${node['Node Type']}(${node['Index Name']})`
    : node['Node Type'];
  return [name, ...(node.Plans ?? []).flatMap(nodeTypes)];
}

for (const pageSize of PAGE_SIZES) {
  const lastPage = Math.ceil(total / pageSize);
  for (const [label, page] of [
    ['first', 1],
    ['middle', Math.ceil(lastPage / 2)],
    ['last', lastPage],
  ]) {
    const { sql, params } = await captureSql((service) =>
      service.listMaliciousHashes(page, pageSize),
    );
    const timing = [[], []];
    const hit = [[], []];
    const read = [[], []];
    const countPart = [[], []];
    const pagePart = [[], []];
    for (const [variant, samples] of (
      await compare(clients, (client) => explain(client, sql, params))
    ).entries()) {
      for (const plan of samples) {
        timing[variant].push(plan['Execution Time']);
        hit[variant].push(plan.Plan['Shared Hit Blocks']);
        read[variant].push(plan.Plan['Shared Read Blocks']);
        countPart[variant].push(nodeMs(plan.Plan, 'Aggregate'));
        pagePart[variant].push(nodeMs(plan.Plan, 'Limit'));
      }
      plans[`${label} page ${page} x ${pageSize} ${'AB'[variant]}`] = nodeTypes(samples[0].Plan);
    }
    const name = `list ${label} (page ${page}, size ${pageSize})`;
    report(`${name} ms`, ...timing);
    report(`${name} shared hit`, ...hit);
    report(`${name} shared read`, ...read);
    report(`${name} count(*) part ms`, ...countPart);
    report(`${name} page rows part ms`, ...pagePart);
  }
}

{
  const sql = 'SELECT count(*)::int AS total FROM intel.malicious_hashes';
  const samples = await compare(clients, (client) => explain(client, sql, []));
  report('count(*) alone ms', ...samples.map((s) => s.map((plan) => plan['Execution Time'])));
  plans['count A'] = nodeTypes(samples[0][0].Plan);
  plans['count B'] = nodeTypes(samples[1][0].Plan);
}

// ---------------------------------------------------------------------------------------------
// Writes (each round rolls back, so both variants keep the same rows)
// ---------------------------------------------------------------------------------------------

const insert = await captureSql((service) => service.addMaliciousHash('0'.repeat(64), 'bench'));

async function walBytes(client, work) {
  const before = (await client.query('SELECT pg_current_wal_insert_lsn() AS lsn')).rows[0].lsn;
  const ms = await work();
  const { rows } = await client.query(
    'SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), $1)::float8 AS bytes',
    [before],
  );
  return { ms, bytes: rows[0].bytes };
}

{
  const samples = await compare(clients, async (client) => {
    const latencies = [];
    await client.query('BEGIN');
    for (let i = 0; i < SINGLE_INSERTS; i++) {
      const started = performance.now();
      await client.query(insert.sql, [randomBytes(32).toString('hex'), 'bench']);
      latencies.push(performance.now() - started);
    }
    await client.query('ROLLBACK');
    return summary(latencies).median;
  });
  report(`one-row add, median of ${SINGLE_INSERTS} ms`, ...samples);
}

{
  const samples = await compare(clients, async (client) => {
    // Every round starts after a checkpoint, so each pays the same full-page images in the WAL.
    await client.query('CHECKPOINT');
    await client.query('BEGIN');
    const measured = await walBytes(client, async () => {
      const started = performance.now();
      await client.query(
        `INSERT INTO intel.malicious_hashes (hash, description)
         SELECT encode(sha256(gen_random_uuid()::text::bytea), 'hex'), 'bulk'
           FROM generate_series(1, $1)`,
        [BULK_INSERT_ROWS],
      );
      return performance.now() - started;
    });
    await client.query('ROLLBACK');
    return measured;
  });
  report(`bulk insert ${BULK_INSERT_ROWS} rows ms`, ...samples.map((s) => s.map((m) => m.ms)));
  report(
    `bulk insert ${BULK_INSERT_ROWS} rows WAL bytes`,
    ...samples.map((s) => s.map((m) => m.bytes)),
  );
}

{
  const { rows } = await clients[1].query(
    `SELECT pg_relation_size('intel.malicious_hashes') AS heap,
            pg_relation_size('intel.malicious_hashes_pkey') AS pkey,
            pg_indexes_size('intel.malicious_hashes') AS indexes`,
  );
  plans.sizesB = rows[0];
}

console.log(JSON.stringify(plans, null, 2));
for (const client of clients) await client.end();
for (const name of ['hli_a', 'hli_b', 'hli_seed']) {
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
}
await admin.end();

if (env.OUT) {
  writeFileSync(
    env.OUT,
    JSON.stringify({ listSize: LIST_SIZE, runs: RUNS, migrationMs, results, plans }, null, 2),
  );
}
