#!/usr/bin/env node
/**
 * Chaos test: keeps endpoint traffic flowing while it kills, restarts and freezes the stack's
 * containers at random, then checks that every guarantee in docs/architecture.md held:
 *
 * - C1 no lost scan: every report the API accepted (202) is stored by state-manager.
 * - C2 every stored scan is analysed (analyzed_at set) and its EICAR hash became a threat.
 * - C3 every threat was terminated: the endpoints answered every terminate, and every answer is
 *      recorded (status eliminated); no command is left open in tcp-commander.
 * - C4 nothing is stuck: both outboxes are drained and every work, retry and parking queue is empty.
 * - C5 the read side recovered: every endpoint is active and connected, and its last scan is the
 *      newest one it reported.
 *
 * The simulated endpoints behave as the protocol asks (docs/architecture.md § 5): REST reports
 * are retried with the same scanId until 202; terminate answers are resent until acked; commands
 * are de-duplicated by commandId; TCP reconnects after any close.
 *
 * Run it only against a throwaway stack: it kills Postgres and RabbitMQ too. It drives the stack
 * through `docker compose`, so COMPOSE_PROJECT_NAME / COMPOSE_FILE select the stack.
 *
 *   docker compose up -d --build
 *   npm run chaos                          # DURATION_S=120 by default
 *   SEED=42 TARGETS=rabbitmq,postgres npm run chaos
 *   TARGETS=postgres ACTIONS=refuse MIN_DOWN_S=60 MAX_DOWN_S=90 npm run chaos   # long DB outage
 *
 * Settings: API_URL, TCP_HOST, TCP_PORT, ENDPOINTS (8), DURATION_S (120), FAULT_EVERY_S (8),
 * MIN_DOWN_S / MAX_DOWN_S (2 / 12, per kill or pause), SETTLE_S (180, time allowed to converge),
 * TARGETS (all six), ACTIONS (kill,restart,pause,refuse; refuse closes Postgres to connections), SEED.
 *
 * Exit code 1 when a check fails. No dependencies; Node 22+ and the docker CLI.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { connect } from 'node:net';

const env = process.env;
const API_URL = env.API_URL ?? 'http://localhost:3000/api';
const TCP_HOST = env.TCP_HOST ?? 'localhost';
const TCP_PORT = Number(env.TCP_PORT ?? 4000);
const ENDPOINTS = Number(env.ENDPOINTS ?? 8);
const DURATION_S = Number(env.DURATION_S ?? 120);
const FAULT_EVERY_S = Number(env.FAULT_EVERY_S ?? 8);
const SETTLE_S = Number(env.SETTLE_S ?? 180);
const MIN_DOWN_S = Number(env.MIN_DOWN_S ?? 2); // shortest and longest kill or pause
const MAX_DOWN_S = Number(env.MAX_DOWN_S ?? 12);
const ACTIONS = (env.ACTIONS ?? 'kill,restart,pause,refuse').split(','); // refuse: Postgres only
const SEED = Number(env.SEED ?? Date.now() % 1_000_000);
const TARGETS = (
  env.TARGETS ?? 'state-manager,hash-analyzer,tcp-commander,api-gateway,rabbitmq,postgres'
).split(',');

const EICAR = '44d88612fea8a8f36de82e1278abb02f'; // seeded in hash-analyzer's list
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message) => console.log(`${new Date().toISOString().slice(11, 23)} ${message}`);

/** mulberry32: the fault sequence is reproducible with the same SEED. */
let state = SEED;
function random() {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = (items) => items[Math.floor(random() * items.length)];
const between = (min, max) => min + random() * (max - min);

function compose(...args) {
  return execFileSync('docker', ['compose', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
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
  )
    .split('\n')
    .filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// Traffic: endpoints that follow the protocol
// ---------------------------------------------------------------------------------------------

const stats = { reports: 0, retries: 0, scanRequests: 0, duplicateCommands: 0, reconnects: 0 };
let trafficOn = true;

class Endpoint {
  constructor() {
    this.uuid = randomUUID();
    /** scanId → whether it carried EICAR; only reports the API accepted. */
    this.accepted = new Map();
    this.answered = new Set(); // commandIds already handled
    this.unacked = new Map(); // terminate answers waiting for an ack, by commandId
    this.buffer = '';
    this.stopped = false;
  }

  start() {
    this.connect();
    this.loop = this.reportLoop();
  }

  connect() {
    const socket = connect(TCP_PORT, TCP_HOST);
    this.socket = socket;
    socket.setNoDelay(true);
    socket.on('connect', () =>
      this.send({ type: 'hello', endpointUuid: this.uuid, nextExpectedAt: this.nextExpectedAt() }),
    );
    socket.on('data', (chunk) => {
      const lines = (this.buffer + chunk.toString()).split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines.filter(Boolean)) this.onFrame(JSON.parse(line));
    });
    socket.on('error', () => undefined);
    socket.on('close', () => {
      this.buffer = '';
      if (!this.stopped) {
        stats.reconnects += 1;
        setTimeout(() => this.connect(), 300 + Math.random() * 700);
      }
    });
  }

  send(frame) {
    if (this.socket && !this.socket.destroyed) this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  onFrame(frame) {
    switch (frame.type) {
      case 'welcome':
        for (const answer of this.unacked.values()) this.send(answer);
        break;
      case 'terminate': {
        if (this.answered.has(frame.commandId)) stats.duplicateCommands += 1;
        this.answered.add(frame.commandId);
        const answer = {
          type: 'terminate_result',
          commandId: frame.commandId,
          scanId: frame.scanId,
          results: frame.hashes.map((hash) => ({ hash, status: 'eliminated' })),
        };
        this.unacked.set(frame.commandId, answer);
        this.send(answer);
        break;
      }
      case 'scan':
        if (this.answered.has(frame.commandId)) {
          stats.duplicateCommands += 1; // already answered over REST; that answer closes it
          break;
        }
        this.answered.add(frame.commandId);
        void this.report(frame.commandId);
        break;
      case 'ack':
        this.unacked.delete(frame.ref);
        break;
      case 'error':
        if (frame.ref && this.unacked.has(frame.ref)) {
          setTimeout(
            () => this.unacked.has(frame.ref) && this.send(this.unacked.get(frame.ref)),
            1000,
          );
        }
        break;
    }
  }

  nextExpectedAt() {
    return new Date(Date.now() + 60_000).toISOString();
  }

  async reportLoop() {
    while (trafficOn) {
      await this.report();
      await sleep(700 + Math.random() * 600);
    }
  }

  /** Sends one report (or a scan command's answer), retrying with the same scanId until 202. */
  async report(commandId) {
    const malicious = Math.random() < 0.3;
    const body = {
      scanId: randomUUID(),
      commandId,
      endpointUuid: this.uuid,
      hashes: [randomBytes(16).toString('hex'), ...(malicious ? [EICAR] : [])],
      nextExpectedAt: this.nextExpectedAt(),
    };
    for (let delay = 200; ; delay = Math.min(delay * 2, 3_000)) {
      try {
        const response = await post('/scan-results', body);
        if (response.status === 202) break;
        if (response.status < 500) throw new Error(`report refused: ${response.status}`);
      } catch (error) {
        if (String(error.message).startsWith('report refused')) throw error;
      }
      stats.retries += 1;
      await sleep(delay);
    }
    stats.reports += 1;
    this.accepted.set(body.scanId, malicious);
  }

  stop() {
    this.stopped = true;
    this.socket?.destroy();
  }
}

async function post(path, body) {
  return fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
}

/** Asks for on-demand scans now and then, retrying until tcp-commander stored the command. */
async function scanRequests(endpoints) {
  while (trafficOn) {
    await sleep(3_000);
    const uuid = endpoints[Math.floor(Math.random() * endpoints.length)].uuid;
    for (let attempt = 0; attempt < 20 && trafficOn; attempt += 1) {
      const response = await post(`/endpoints/${uuid}/scan`).catch(() => undefined);
      if (response?.status === 202) {
        stats.scanRequests += 1;
        break;
      }
      await sleep(1_000);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Faults
// ---------------------------------------------------------------------------------------------

const faults = [];

async function chaos() {
  const until = Date.now() + DURATION_S * 1000;
  while (Date.now() < until) {
    await sleep(Math.min(between(0.5, 1.5) * FAULT_EVERY_S * 1000, until - Date.now()));
    if (Date.now() >= until) break;
    const target = pick(TARGETS);
    const picked = pick(ACTIONS);
    const action = picked === 'refuse' && target !== 'postgres' ? 'kill' : picked;
    const downMs = Math.round(between(MIN_DOWN_S, MAX_DOWN_S) * 1000);
    faults.push(`${action} ${target}`);
    log(`FAULT ${action} ${target}${action === 'restart' ? '' : ` for ${downMs} ms`}`);
    try {
      if (action === 'refuse') {
        // Postgres up but refusing connections fails every query at once; a stopped container
        // makes connects hang instead, which uses up no retries.
        admin('ALTER DATABASE "window" ALLOW_CONNECTIONS false');
        const end = Date.now() + downMs;
        while (Date.now() < end) {
          admin("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'window'");
          await sleep(2_000);
        }
        admin('ALTER DATABASE "window" ALLOW_CONNECTIONS true');
      } else if (action === 'kill') {
        compose('kill', '-s', 'SIGKILL', target);
        await sleep(downMs);
        compose('start', target);
      } else if (action === 'restart') {
        compose('restart', '-t', '10', target);
      } else {
        compose('pause', target);
        await sleep(downMs);
        compose('unpause', target);
      }
    } catch (error) {
      log(`fault command failed: ${error.message}`);
    }
  }
}

/** Runs SQL as the superuser on the `postgres` database, so it works while `window` is closed. */
function admin(statement) {
  compose('exec', '-T', 'postgres', 'psql', '-U', 'window', '-d', 'postgres', '-tAc', statement);
}

/** Puts every container back up, whatever the last fault left behind. */
function heal() {
  if (TARGETS.includes('postgres')) {
    try {
      admin('ALTER DATABASE "window" ALLOW_CONNECTIONS true');
    } catch {
      // Postgres is still starting; a refusal is never left behind by a kill, only by an abort.
    }
  }
  for (const target of TARGETS) {
    try {
      compose('unpause', target);
    } catch {
      // Not paused.
    }
  }
  try {
    compose('up', '-d', '--wait', ...TARGETS);
  } catch (error) {
    // A service still connecting can fail its health check; the checks below wait for it anyway.
    log(
      `not every container is healthy yet: ${error.stderr?.toString().trim().split('\n').at(-1)}`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------

async function queueDepths() {
  const rows = compose(
    'exec',
    '-T',
    'rabbitmq',
    'rabbitmqctl',
    '-q',
    'list_queues',
    'name',
    'messages',
  )
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([name]) => name?.startsWith('window.') && !name.startsWith('window.broadcast'));
  return rows.map(([name, messages]) => ({ name, messages: Number(messages) }));
}

/** Returns the failed checks; empty once the system has converged. */
async function check(endpoints) {
  const failed = [];
  const uuids = `'{${endpoints.map((e) => e.uuid).join(',')}}'::uuid[]`;

  const scans = new Map(
    sql(
      `SELECT id, analyzed_at IS NOT NULL, coalesce(malicious_count, -1) FROM state.scans
        WHERE endpoint_uuid = ANY(${uuids})`,
    ).map((row) => {
      const [id, analyzed, malicious] = row.split('|');
      return [id, { analyzed: analyzed === 't', malicious: Number(malicious) }];
    }),
  );
  const accepted = endpoints.flatMap((e) => [...e.accepted]);
  const lost = accepted.filter(([id]) => !scans.has(id));
  if (lost.length) failed.push(`C1 ${lost.length} accepted scans not stored, e.g. ${lost[0][0]}`);

  const unanalysed = [...scans.values()].filter((scan) => !scan.analyzed).length;
  if (unanalysed) failed.push(`C2 ${unanalysed} scans not analysed`);
  const wrong = accepted.filter(
    ([id, malicious]) => scans.get(id)?.analyzed && scans.get(id).malicious !== (malicious ? 1 : 0),
  );
  if (wrong.length) failed.push(`C2 ${wrong.length} scans with a wrong threat count`);

  const [pendingThreats] = sql(
    `SELECT count(*) FROM state.threats WHERE endpoint_uuid = ANY(${uuids}) AND status <> 'eliminated'`,
  );
  if (Number(pendingThreats)) failed.push(`C3 ${pendingThreats} threats not eliminated`);
  const [openCommands] = sql(
    `SELECT count(*) FROM commander.commands WHERE endpoint_uuid = ANY(${uuids}) AND completed_at IS NULL`,
  );
  if (Number(openCommands)) failed.push(`C3 ${openCommands} commands still open`);

  const [outbox] = sql(
    `SELECT (SELECT count(*) FROM state.outbox WHERE published_at IS NULL)
          + (SELECT count(*) FROM commander.outbox WHERE published_at IS NULL)`,
  );
  if (Number(outbox)) failed.push(`C4 ${outbox} outbox rows not published`);
  const busy = (await queueDepths()).filter((queue) => queue.messages > 0);
  if (busy.length) {
    failed.push(`C4 messages left: ${busy.map((q) => `${q.name}=${q.messages}`).join(', ')}`);
  }

  const response = await fetch(`${API_URL}/endpoints?pageSize=100`).catch(() => undefined);
  if (!response?.ok) {
    failed.push(`C5 endpoint list unavailable (${response?.status ?? 'unreachable'})`);
  } else {
    const items = new Map((await response.json()).items.map((item) => [item.uuid, item]));
    const [staleLastScan] = sql(
      `SELECT count(*) FROM state.endpoints e
        WHERE uuid = ANY(${uuids}) AND last_scan_id IS DISTINCT FROM (
          SELECT id FROM state.scans s WHERE s.endpoint_uuid = e.uuid
           ORDER BY received_at DESC LIMIT 1)`,
    );
    if (Number(staleLastScan)) {
      failed.push(`C5 ${staleLastScan} endpoints whose last scan is not their newest report`);
    }
    for (const endpoint of endpoints) {
      const item = items.get(endpoint.uuid);
      if (item?.state !== 'active' || !item.connected) {
        failed.push(
          `C5 ${endpoint.uuid} is ${item?.state ?? 'missing'}, connected=${item?.connected}`,
        );
      }
    }
  }
  return failed;
}

async function parked() {
  const lines = [];
  for (const { name, messages } of await queueDepths()) {
    if (!name.endsWith('.parking') || messages === 0) continue;
    // Peeks through the management API from inside the container; requeue keeps the messages.
    const peek = compose(
      'exec',
      '-T',
      'rabbitmq',
      'wget',
      '-qO-',
      '--header',
      'content-type: application/json',
      '--post-data',
      '{"count":5,"ackmode":"ack_requeue_true","encoding":"auto"}',
      `http://window:window@127.0.0.1:15672/api/queues/%2F/${name}/get`,
    );
    for (const message of JSON.parse(peek)) {
      lines.push(`${name}: ${message.properties.type} ${message.payload.slice(0, 160)}`);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------

log(`Seed ${SEED}; ${ENDPOINTS} endpoints; faults on ${TARGETS.join(', ')} for ${DURATION_S} s`);
const endpoints = Array.from({ length: ENDPOINTS }, () => new Endpoint());
endpoints.forEach((endpoint) => endpoint.start());
const requests = scanRequests(endpoints);

await chaos();
log('Faults stopped; bringing every container back up');
heal();
trafficOn = false;
await Promise.all([requests, ...endpoints.map((endpoint) => endpoint.loop)]);
log(`Traffic stopped: ${JSON.stringify(stats)}`);

let failed = [];
const deadline = Date.now() + SETTLE_S * 1000;
for (;;) {
  failed = await check(endpoints).catch((error) => [`check failed: ${error.message}`]);
  if (failed.length === 0 || Date.now() > deadline) break;
  log(`Waiting to converge: ${failed[0]}${failed.length > 1 ? ` (+${failed.length - 1})` : ''}`);
  await sleep(5_000);
}
const parkedMessages = await parked().catch((error) => [
  `could not read parking: ${error.message}`,
]);
endpoints.forEach((endpoint) => endpoint.stop());

console.log(`\nFaults (${faults.length}): ${faults.join(', ')}`);
console.log(`Traffic: ${JSON.stringify(stats)}`);
if (parkedMessages.length) console.log(`Parked:\n  ${parkedMessages.join('\n  ')}`);
if (failed.length) {
  console.log(`\nFAILED (seed ${SEED}):\n  ${failed.join('\n  ')}`);
  process.exit(1);
}
console.log(`\nPASSED: C1-C5 held after ${faults.length} faults (seed ${SEED})`);
