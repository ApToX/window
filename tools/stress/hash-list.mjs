#!/usr/bin/env node
/**
 * Stress test for hash-analyzer's in-memory malicious list (see docs/architecture.md,
 * § 6.3 and § 12.2 item 12). It runs against a Docker Compose stack with several hash-analyzer
 * instances, and reports:
 *
 * - S1 big list: how long each instance takes to read the list and build its Set (the Set build
 *   blocks the event loop), and the containers' memory.
 * - S2 change burst: API latency for many concurrent adds, and how many full reads each instance
 *   ran (single-flight should keep this far below one per change).
 * - S3 scans during reloads: reports keep flowing while the list reloads; afterwards no message
 *   may be left in a work, retry or parking queue. A probe also times hash-analyzer's own API,
 *   which shows the event-loop pauses from outside.
 * - S4 correctness: after the burst and a round of delete-and-re-add edits, several reports
 *   containing every added hash must each come back with every one of them as a threat,
 *   whichever instance analysed it.
 *
 * Only correctness fails the run (exit code 1): failed requests, missed hashes, parked or stuck
 * messages. Timings and memory are reported, not asserted, because no limits are agreed yet.
 *
 * Use a throwaway stack: the reports leave a few endpoints behind in state-manager. Rows this
 * script adds to the list are marked with the description `stress-test` and removed at the end
 * (set KEEP=1 to keep them, so the next run skips seeding).
 *
 *   SCAN_RESULTS_RATE_LIMIT=0 UI_WRITE_RATE_LIMIT=0 docker compose up -d --build --scale hash-analyzer=3
 *   npm run stress                     # LIST_SIZE=1000000 CHANGES=1000 by default
 *   LIST_SIZE=5000000 npm run stress
 *
 * No dependencies; Node 22+, the docker CLI, and the stack's default ports and credentials.
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const env = process.env;
const API_URL = env.API_URL ?? 'http://localhost:3000/api';
const RABBITMQ_API = env.RABBITMQ_API ?? 'http://localhost:15672/api';
const RABBITMQ_AUTH = `Basic ${Buffer.from(env.RABBITMQ_CREDENTIALS ?? 'window:window').toString('base64')}`;
const LIST_SIZE = Number(env.LIST_SIZE ?? 1_000_000);
const CHANGES = Number(env.CHANGES ?? 1_000);
const CONCURRENCY = Number(env.CONCURRENCY ?? 50);
const SCAN_REPORTS = Number(env.SCAN_REPORTS ?? 300);
const EDITS = Math.min(50, CHANGES);
const KEEP = env.KEEP === '1';
const TIMEOUT_MS = Number(env.TIMEOUT_MS ?? 180_000);

const MARK = 'stress-test'; // the description of every row this script adds
const BURST = `${MARK}-burst`; // the rows added through the API in S2 and S4
const MAX_HASHES_PER_REPORT = 10_000; // api-gateway's limit
const LOADED = /Loaded (\d+) hashes \(query (\d+) ms, building the set (\d+) ms\)/;

const run = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomHash = () => randomBytes(32).toString('hex');
const failures = [];

if (CHANGES > MAX_HASHES_PER_REPORT) {
  throw new Error(`CHANGES must be at most ${MAX_HASHES_PER_REPORT}: S4 reports them in one scan`);
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

function sql(statement) {
  return compose(
    'exec',
    '-T',
    'postgres',
    'psql',
    '-U',
    'window',
    '-d',
    'window',
    '-tAc',
    statement,
  );
}

async function call(method, path, body) {
  const started = performance.now();
  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  }).catch((error) => {
    throw new Error(`${method} ${path} failed: ${error.cause?.code ?? error.message}`);
  });
  const text = await response.text();
  const ms = performance.now() - started;
  if (!response.ok) {
    throw new Error(`${method} ${path} answered ${response.status}: ${text.slice(0, 200)}`);
  }
  return { ms, body: text ? JSON.parse(text) : undefined };
}

/** Runs `task` over `items` with at most `concurrency` in flight; failures are recorded. */
async function pool(items, concurrency, task) {
  const results = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < items.length) {
        const index = next++;
        try {
          results[index] = await task(items[index]);
        } catch (error) {
          failures.push(String(error.message ?? error));
        }
      }
    }),
  );
  return results.filter(Boolean);
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) =>
    Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0);
  return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

/** The "Loaded N hashes" lines an instance logged since `since` (an ISO timestamp). */
function loadsSince(instance, since) {
  // Nest colours its output even without a terminal, so strip the escape codes first.
  const output = execFileSync('docker', ['logs', '--since', since, instance], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).replace(/\x1b\[[0-9;]*m/g, '');
  return [...output.matchAll(new RegExp(LOADED, 'g'))].map(([, size, query, build]) => ({
    size: Number(size),
    queryMs: Number(query),
    buildMs: Number(build),
  }));
}

const UNITS = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3 };

/** Samples the containers' memory in the background and keeps each one's peak. */
function sampleMemory(instances) {
  const peaks = new Map(instances.map((instance) => [instance, 0]));
  let running = true;
  const loop = (async () => {
    while (running) {
      const { stdout } = await run('docker', [
        'stats',
        '--no-stream',
        '--format',
        '{{.Name}} {{.MemUsage}}',
        ...instances,
      ]);
      for (const line of stdout.trim().split('\n')) {
        const [name, usage] = line.split(' ');
        const [, amount, unit] = /^([\d.]+)(\w+)$/.exec(usage) ?? [];
        const bytes = Number(amount) * (UNITS[unit] ?? 0);
        peaks.set(name, Math.max(peaks.get(name) ?? 0, bytes));
      }
    }
  })();
  return async () => {
    running = false;
    await loop;
    return peaks;
  };
}

/** Times hash-analyzer's own API every 100 ms until stopped; slow answers mean a paused loop. */
function probeLatency() {
  const samples = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      try {
        samples.push((await call('GET', '/malicious-hashes?page=1&pageSize=1')).ms);
      } catch (error) {
        failures.push(`Probe: ${error.message}`);
      }
      await sleep(100);
    }
  })();
  return async () => {
    running = false;
    await loop;
    return stats(samples);
  };
}

async function queueDepths() {
  const response = await fetch(`${RABBITMQ_API}/queues/%2F`, {
    headers: { authorization: RABBITMQ_AUTH },
  });
  const queues = await response.json();
  return queues
    .filter((queue) => queue.name.startsWith('window.') && !queue.exclusive)
    .map((queue) => ({ name: queue.name, messages: queue.messages ?? 0 }));
}

const mb = (bytes) => `${Math.round(bytes / 1024 ** 2)} MB`;
const section = (title) => console.log(`\n=== ${title} ===`);

// ---------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------

async function bigList(instances) {
  section(`S1 big list: ${LIST_SIZE.toLocaleString()} seeded hashes`);
  const seeding = performance.now();
  sql(
    `INSERT INTO intel.malicious_hashes (hash, description)
     SELECT encode(sha256(('${MARK}-' || i)::bytea), 'hex'), '${MARK}'
     FROM generate_series(1, ${LIST_SIZE}) i ON CONFLICT DO NOTHING`,
  );
  const total = Number(sql('SELECT count(*) FROM intel.malicious_hashes'));
  console.log(
    `Seeded in ${Math.round((performance.now() - seeding) / 1000)} s; list size ${total}`,
  );

  // One change through the API makes every instance reload (its own change, or the broadcast).
  const since = new Date().toISOString();
  const stopMemory = sampleMemory(instances);
  // With a big list the gateway may give up on this call; the change still commits.
  await call('POST', '/malicious-hashes', { hash: randomHash(), description: MARK }).catch(
    (error) => failures.push(error.message),
  );
  await settle(instances, since);
  const peaks = await stopMemory();

  console.table(
    instances.map((instance) => {
      const last = loadsSince(instance, since).at(-1) ?? {};
      return {
        instance,
        hashes: last.size,
        'query ms': last.queryMs,
        'build Set ms (event loop blocked)': last.buildMs,
        'peak memory': mb(peaks.get(instance)),
      };
    }),
  );
}

async function burstWithScans(instances) {
  section(
    `S2 + S3: ${CHANGES} adds at ${CONCURRENCY} concurrent, ${SCAN_REPORTS} reports meanwhile`,
  );
  const added = Array.from({ length: CHANGES }, randomHash);
  const reporters = Array.from({ length: 10 }, () => randomUUID());
  const since = new Date().toISOString();
  const stopMemory = sampleMemory(instances);
  const stopProbe = probeLatency();

  const [adds, reports] = await Promise.all([
    pool(added, CONCURRENCY, (hash) =>
      call('POST', '/malicious-hashes', { hash, description: BURST }),
    ),
    pool(Array.from({ length: SCAN_REPORTS }), 10, () =>
      call('POST', '/scan-results', {
        scanId: randomUUID(),
        endpointUuid: reporters[Math.floor(Math.random() * reporters.length)],
        hashes: [...Array.from({ length: 999 }, randomHash), added[0]],
        nextExpectedAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      }),
    ),
  ]);

  await settle(instances, since);
  const probe = await stopProbe();
  const peaks = await stopMemory();

  console.log('POST /malicious-hashes latency (ms):', stats(adds.map((a) => a.ms)));
  console.log('POST /scan-results latency (ms):', stats(reports.map((r) => r.ms)));
  console.log('hash-analyzer API probe during reloads (ms):', probe);
  console.table(
    instances.map((instance) => {
      const loads = loadsSince(instance, since);
      return {
        instance,
        'full reads': loads.length,
        'max build Set ms': Math.max(0, ...loads.map((l) => l.buildMs)),
        'peak memory': mb(peaks.get(instance)),
      };
    }),
  );
  return added;
}

async function queuesDrain() {
  section('S3 queues drain');
  const deadline = Date.now() + TIMEOUT_MS;
  let busy = [];
  while (Date.now() < deadline) {
    busy = (await queueDepths()).filter((queue) => queue.messages > 0);
    if (busy.length === 0) {
      console.log('Every work, retry and parking queue is empty');
      return;
    }
    await sleep(2_000);
  }
  console.table(busy);
  failures.push(
    `Messages left in queues: ${busy.map((q) => `${q.name}=${q.messages}`).join(', ')}`,
  );
}

async function correctness(instances, added) {
  section(`S4 correctness: ${EDITS} delete-and-re-add edits, then reports of all ${added.length}`);
  const since = new Date().toISOString();
  await pool(added.slice(0, EDITS), EDITS, async (hash) => {
    await call('DELETE', `/malicious-hashes/${hash}`);
    await call('POST', '/malicious-hashes', { hash, description: BURST });
  });

  // A request the gateway gave up on may still commit later, so the database, not the script,
  // says which hashes are listed. Report only once every instance has caught up with it.
  await settle(instances, since);
  const expected = Number(
    sql(`SELECT count(*) FROM intel.malicious_hashes WHERE description = '${BURST}'`),
  );

  // Several reports, so that each instance is likely to analyse at least one.
  const endpoints = Array.from({ length: instances.length * 3 }, () => randomUUID());
  await pool(endpoints, endpoints.length, (endpointUuid) =>
    call('POST', '/scan-results', {
      scanId: randomUUID(),
      endpointUuid,
      hashes: added,
      nextExpectedAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    }),
  );

  const results = await pool(endpoints, endpoints.length, async (endpointUuid) => {
    const deadline = Date.now() + TIMEOUT_MS;
    while (Date.now() < deadline) {
      const threats = await call('GET', `/endpoints/${endpointUuid}/threats?pageSize=1`).catch(
        () => null,
      );
      if (threats?.body?.total) {
        return { endpointUuid, threats: threats.body.total };
      }
      await sleep(500);
    }
    return { endpointUuid, threats: 0 };
  });

  console.table(results.map((r) => ({ ...r, expected })));
  const missed = results.filter((r) => r.threats !== expected);
  if (missed.length > 0) {
    failures.push(`${missed.length} of ${results.length} reports missed hashes on the list`);
  }
}

/**
 * Waits until every instance's latest load has the database's current size, and that has held
 * for twice the longest read (so no read that started before the last commit is still running).
 * A heuristic: equal sizes could hide different contents, which this script's edits never cause.
 */
async function settle(instances, since) {
  const deadline = Date.now() + TIMEOUT_MS;
  let stableFrom;
  while (Date.now() < deadline) {
    const total = Number(sql('SELECT count(*) FROM intel.malicious_hashes'));
    const latest = instances.map((instance) => loadsSince(instance, since).at(-1));
    const longest = Math.max(1_000, ...latest.map((l) => (l ? l.queryMs + l.buildMs : 0)));
    if (latest.every((load) => load?.size === total)) {
      stableFrom ??= Date.now();
      if (Date.now() - stableFrom >= 2 * longest) {
        console.log(`Every instance holds the ${total} listed hashes`);
        return;
      }
    } else {
      stableFrom = undefined;
    }
    await sleep(1_000);
  }
  failures.push(
    `The instances did not settle on the database's list within ${TIMEOUT_MS / 1000} s`,
  );
}

async function cleanUp() {
  if (KEEP) {
    console.log(`\nKEEP=1: the ${MARK} rows stay on the list`);
    return;
  }
  section('Clean-up');
  try {
    sql(`DELETE FROM intel.malicious_hashes WHERE description LIKE '${MARK}%'`);
    console.log(`Removed the ${MARK} rows`);
    // The SQL delete broadcasts nothing; one change through the API makes every instance reload.
    const sentinel = randomHash();
    await call('POST', '/malicious-hashes', { hash: sentinel, description: MARK });
    await call('DELETE', `/malicious-hashes/${sentinel}`);
  } catch (error) {
    failures.push(
      `Clean-up: ${error.message} (instances drop the rows on their next timed reload)`,
    );
  }
}

// ---------------------------------------------------------------------------------------------

const instances = compose('ps', '--format', '{{.Name}}', 'hash-analyzer')
  .split('\n')
  .filter(Boolean);
if (instances.length === 0) {
  throw new Error(
    'No hash-analyzer container is running: docker compose up -d --scale hash-analyzer=3',
  );
}
await call('GET', '/health/ready');
console.log(
  `Against ${API_URL}, ${instances.length} hash-analyzer instances: ${instances.join(', ')}`,
);

try {
  await bigList(instances);
  const added = await burstWithScans(instances);
  await queuesDrain();
  await correctness(instances, added);
} catch (error) {
  failures.push(`Run stopped: ${error.message}`);
} finally {
  await cleanUp();
}

section('Result');
if (failures.length > 0) {
  // Group identical failures, ignoring the hash or id each one names.
  const counts = new Map();
  for (const failure of failures) {
    const key = failure.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{32,128}/g, '…');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  console.log(`FAILED (${failures.length}):`);
  for (const [failure, count] of counts) console.log(`- ${count} × ${failure}`);
  process.exitCode = 1;
} else {
  console.log('PASSED: no failed requests, no missed hashes, no stuck messages');
}
