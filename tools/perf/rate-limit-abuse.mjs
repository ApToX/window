// One client of the gateway rate-limit benchmark. Each container is one client address, so run the
// abusive and the well-behaved client in separate containers on the stack's network, at the same time:
//
//   podman compose -p perf -f docker-compose.yml -f tools/perf/rate-limit-abuse.compose.yml up -d api-gateway
//   podman run --rm --network perf_default -v ./tools/perf:/perf:ro -e MODE=valid node:24-alpine node /perf/rate-limit-abuse.mjs &
//   podman run --rm --network perf_default -v ./tools/perf:/perf:ro -e MODE=good node:24-alpine node /perf/rate-limit-abuse.mjs
//
// MODE=valid sends largest-size scan reports (10,000 SHA-512 hashes, about 1.3 MB), MODE=malformed the
// same body cut short by one byte, MODE=good small reports. Prints one JSON line: status counts and
// latency. Gateway CPU comes from its cgroup (`cat /sys/fs/cgroup/cpu.stat`) and event-loop delay from
// event-loop-delay.mjs (`podman kill --signal WINCH <gateway>`, then read /tmp/event-loop-delay.json).
import { randomBytes, randomUUID } from 'node:crypto';

const API_URL = process.env.API_URL ?? 'http://api-gateway:3000/api';
const MODE = process.env.MODE ?? 'good';
const RATE = Number(process.env.RATE ?? (MODE === 'good' ? 1 : 50));
const DURATION_S = Number(process.env.DURATION_S ?? 20);
const HASHES = Number(process.env.HASHES ?? (MODE === 'good' ? 3 : 10_000));

if (!['valid', 'malformed', 'good'].includes(MODE)) {
  throw new Error(`MODE must be valid, malformed or good, got ${MODE}`);
}

// One scanId per client, so the state-manager stores each run's accepted reports once.
const report = JSON.stringify({
  scanId: randomUUID(),
  endpointUuid: randomUUID(),
  hashes: Array.from({ length: HASHES }, () => randomBytes(64).toString('hex')),
  nextExpectedAt: new Date(Date.now() + 3_600_000).toISOString(),
});
const body = MODE === 'malformed' ? report.slice(0, -1) : report;

const statuses = {};
const latencies = [];
let errors = 0;

async function send() {
  const started = performance.now();
  try {
    const response = await fetch(`${API_URL}/scan-results`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    await response.arrayBuffer();
    statuses[response.status] = (statuses[response.status] ?? 0) + 1;
    latencies.push(performance.now() - started);
  } catch {
    errors += 1;
  }
}

const total = Math.round(RATE * DURATION_S);
const start = performance.now();
const pending = [];
for (let i = 0; i < total; i += 1) {
  const wait = start + (i * 1000) / RATE - performance.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  pending.push(send());
}
await Promise.all(pending);

latencies.sort((a, b) => a - b);
const percentile = (p) =>
  latencies.length
    ? +latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))].toFixed(1)
    : null;
console.log(
  JSON.stringify({
    mode: MODE,
    sent: total,
    bodyBytes: body.length,
    statuses,
    errors,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: latencies.length ? +latencies.at(-1).toFixed(1) : null,
  }),
);
