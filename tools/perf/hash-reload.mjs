#!/usr/bin/env node
/**
 * Measures one hash-analyzer list reload (`MaliciousHashesService.reloadCache()`) against a real
 * Postgres: how long the event loop stalls, how slow HTTP gets on the instance meanwhile, the
 * process's peak memory, the reload's wall time, and add/remove latency.
 *
 * Each run is a fresh child process: it loads the list once (the old Set), then measures one more
 * reload while a worker thread probes an HTTP server on the main thread every PROBE_MS. Variants
 * are compiled copies of services/hash-analyzer/dist; runs alternate between them (A, B, A, B...)
 * after one discarded warm-up each, and the summary compares every variant with the first one.
 *
 *   npm run build -w @window/hash-analyzer
 *   cp -r services/hash-analyzer/dist services/hash-analyzer/node_modules/.perf/baseline
 *   # change the code, build again, then:
 *   DATABASE_URL=postgres://window:window@localhost:55440/window LIST_SIZE=1000000 RUNS=9 \
 *     node tools/perf/hash-reload.mjs services/hash-analyzer/node_modules/.perf/baseline services/hash-analyzer/dist
 *
 * The variant directories must sit inside services/hash-analyzer so their imports resolve. Use a
 * throwaway Postgres: unless the table already holds exactly LIST_SIZE rows, the script empties it
 * and seeds LIST_SIZE SHA-256 hashes. It prints one JSON line per run, then the comparison.
 *
 * Run it on Linux, like the services: libuv on Windows drains a busy socket in longer stretches,
 * which changes the stalls. From a Windows checkout, run it in a container that mounts the
 * checkout at its WSL path, so the workspace symlinks in node_modules resolve:
 *
 *   podman run --rm --network host -v "$PWD:/mnt/c/<path>" -w /mnt/c/<path> -e DATABASE_URL=... \
 *     node:24-alpine node tools/perf/hash-reload.mjs <variant dirs>
 */
import { execFileSync } from 'node:child_process';
import { Agent, createServer, get } from 'node:http';
import { createRequire } from 'node:module';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const env = process.env;
const DATABASE_URL = env.DATABASE_URL ?? 'postgres://window:window@localhost:5432/window';
const LIST_SIZE = Number(env.LIST_SIZE ?? 1_000_000);
const RUNS = Number(env.RUNS ?? 7);
const PROBE_MS = Number(env.PROBE_MS ?? 5);
const SERVICE = 'malicious-hashes/malicious-hashes.service.js';

const percentile = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
const now = () => performance.timeOrigin + performance.now();
const median = (values) =>
  percentile(
    [...values].sort((a, b) => a - b),
    0.5,
  );

if (!isMainThread) {
  probe(workerData);
} else if (process.argv[2] === '--child') {
  await child(resolve(process.argv[3]));
} else {
  await driver(process.argv.slice(2).map((dir) => resolve(dir)));
}

/** Worker thread: times GET requests to the main thread's server until told to stop. */
function probe({ port }) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const requests = [];
  let running = true;
  parentPort.on('message', () => {
    running = false;
  });
  const next = () => {
    if (!running) {
      parentPort.postMessage(requests);
      return;
    }
    const startedAt = now();
    get({ port, path: '/health', agent }, (response) => {
      response.resume();
      response.on('end', () => {
        requests.push({ startedAt, endedAt: now() });
        setTimeout(next, PROBE_MS);
      });
    });
  };
  next();
}

async function child(variantDir) {
  const require = createRequire(resolve(variantDir, 'package.json'));
  require('reflect-metadata');
  const { PgDatabase } = await import(pathToFileURL(require.resolve('@window/database')).href);
  const { MaliciousHashesService } = await import(pathToFileURL(resolve(variantDir, SERVICE)).href);

  const db = new PgDatabase(DATABASE_URL);
  const bus = { publish: async () => {}, onBroadcast: () => {} };
  const service = new MaliciousHashesService(db, { refreshIntervalMs: 1e9 }, bus);
  await service.reloadCache();
  globalThis.gc();

  const server = createServer((_request, response) => response.end('ok'));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { port: server.address().port },
  });
  await new Promise((done) => setTimeout(done, 200));

  const rssBefore = process.memoryUsage().rss;
  const delay = monitorEventLoopDelay({ resolution: 1 });
  let lastTick = performance.now();
  let maxTickGapMs = 0;
  const ticker = setInterval(() => {
    maxTickGapMs = Math.max(maxTickGapMs, performance.now() - lastTick);
    lastTick = performance.now();
  }, 1);
  delay.enable();
  const startedAt = now();
  await service.reloadCache();
  const endedAt = now();
  const reloadMs = endedAt - startedAt;
  // A stall that ends with the reload is only recorded when the next timer fires.
  await new Promise((done) => setTimeout(done, 50));
  delay.disable();
  clearInterval(ticker);
  const peakRssMb = (process.resourceUsage().maxRSS * 1024) / 2 ** 20;

  worker.postMessage('stop');
  const requests = await new Promise((done) => worker.once('message', done));
  await worker.terminate();
  // Every request that was in flight at any point during the reload.
  const latencies = requests
    .filter((request) => request.endedAt >= startedAt && request.startedAt <= endedAt)
    .map((request) => request.endedAt - request.startedAt)
    .sort((a, b) => a - b);
  server.close();

  const { rows } = await db.query('SELECT count(*)::int AS count FROM intel.malicious_hashes');
  const cached = service.cachedHashes.size;
  if (cached !== rows[0].count) {
    throw new Error(`cache holds ${cached} hashes, the table ${rows[0].count}`);
  }

  const hash = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
  let writeStartedAt = performance.now();
  await service.addMaliciousHash(hash, 'perf-probe');
  const addMs = performance.now() - writeStartedAt;
  const added = service.filterMalicious([hash]).length === 1;
  writeStartedAt = performance.now();
  await service.removeMaliciousHash(hash);
  const removeMs = performance.now() - writeStartedAt;
  if (!added || service.filterMalicious([hash]).length !== 0) {
    throw new Error('an add or remove was not reflected in the cache');
  }
  await db.close();

  console.log(
    JSON.stringify({
      reloadMs,
      eldMaxMs: delay.max / 1e6,
      eldP99Ms: delay.percentile(99) / 1e6,
      maxTickGapMs,
      httpMaxMs: latencies.at(-1),
      httpP99Ms: percentile(latencies, 0.99),
      httpN: latencies.length,
      peakRssMb,
      rssBeforeMb: rssBefore / 2 ** 20,
      addMs,
      removeMs,
    }),
  );
}

async function driver(variants) {
  if (variants.length === 0) {
    throw new Error('Pass one or more compiled hash-analyzer dist directories');
  }
  await seed(variants[0]);

  const results = new Map(variants.map((variant) => [variant, []]));
  for (let run = 0; run <= RUNS; run += 1) {
    for (const variant of variants) {
      const output = execFileSync(
        process.execPath,
        ['--expose-gc', fileURLToPath(import.meta.url), '--child', variant],
        { encoding: 'utf8', env: { ...env, DATABASE_URL } },
      );
      const result = JSON.parse(output.trim().split('\n').at(-1));
      console.log(JSON.stringify({ variant, run, warmUp: run === 0, ...result }));
      if (run > 0) {
        results.get(variant).push(result);
      }
    }
  }
  summarize(variants, results);
}

async function seed(variantDir) {
  const require = createRequire(resolve(variantDir, 'package.json'));
  const { PgDatabase, migrate } = await import(
    pathToFileURL(require.resolve('@window/database')).href
  );
  const { MIGRATIONS, SCHEMA } = await import(
    pathToFileURL(resolve(variantDir, 'database/migrations.js')).href
  );
  const db = new PgDatabase(DATABASE_URL);
  await migrate(db, SCHEMA, MIGRATIONS);
  const { rows } = await db.query('SELECT count(*)::int AS count FROM intel.malicious_hashes');
  if (rows[0].count !== LIST_SIZE) {
    await db.query('TRUNCATE intel.malicious_hashes');
    await db.query(
      `INSERT INTO intel.malicious_hashes (hash, description)
       SELECT encode(sha256(i::text::bytea), 'hex'), 'perf' FROM generate_series(1, $1) i`,
      [LIST_SIZE],
    );
    await db.query('VACUUM ANALYZE intel.malicious_hashes');
  }
  await db.close();
}

function summarize(variants, results) {
  const metrics = Object.keys(results.get(variants[0])[0]);
  const [baseline, ...candidates] = variants;
  for (const candidate of candidates) {
    console.log(`\n${baseline}\n  vs ${candidate}`);
    console.log(
      'metric | baseline median (p95, min-max) | candidate median (p95, min-max) | change | p',
    );
    for (const metric of metrics) {
      const a = results.get(baseline).map((result) => result[metric]);
      const b = results.get(candidate).map((result) => result[metric]);
      const change = ((median(b) - median(a)) / median(a)) * 100;
      console.log(
        `${metric} | ${describe(a)} | ${describe(b)} | ${change.toFixed(1)}% | ${mannWhitneyP(a, b).toFixed(4)}`,
      );
    }
  }
}

function describe(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const format = (value) => value.toFixed(1);
  return `${format(median(sorted))} (${format(percentile(sorted, 0.95))}, ${format(sorted[0])}-${format(sorted.at(-1))}) n=${sorted.length}`;
}

/** Two-sided Mann-Whitney U with the normal approximation and a tie correction. */
function mannWhitneyP(a, b) {
  const all = [
    ...a.map((value) => ({ value, group: 0 })),
    ...b.map((value) => ({ value, group: 1 })),
  ];
  all.sort((x, y) => x.value - y.value);
  const ranks = new Array(all.length);
  let tieTerm = 0;
  for (let start = 0; start < all.length;) {
    let end = start;
    while (end + 1 < all.length && all[end + 1].value === all[start].value) end += 1;
    const ties = end - start + 1;
    tieTerm += ties ** 3 - ties;
    for (let index = start; index <= end; index += 1) ranks[index] = (start + end) / 2 + 1;
    start = end + 1;
  }
  const rankSumA = all.reduce(
    (sum, entry, index) => sum + (entry.group === 0 ? ranks[index] : 0),
    0,
  );
  const n1 = a.length;
  const n2 = b.length;
  const u = rankSumA - (n1 * (n1 + 1)) / 2;
  const n = n1 + n2;
  const sigma = Math.sqrt(((n1 * n2) / 12) * (n + 1 - tieTerm / (n * (n - 1))));
  if (sigma === 0) return 1;
  const z = (Math.abs(u - (n1 * n2) / 2) - 0.5) / sigma;
  return Math.min(1, 2 * (1 - normalCdf(z)));
}

function normalCdf(z) {
  // Abramowitz and Stegun 26.2.17, accurate to about 1e-7.
  const t = 1 / (1 + 0.2316419 * z);
  const density = Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);
  const tail =
    density *
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return 1 - tail;
}
