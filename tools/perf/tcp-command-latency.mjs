#!/usr/bin/env node
/**
 * Benchmark: how long a new command takes to reach an endpoint device over TCP, against a running
 * stack. DEVICES endpoints connect to TCP_HOST:TCP_PORT and each, REQUESTS times in turn:
 *
 * - scan: POST /api/endpoints/:uuid/scan, then waits for the `scan` frame with that commandId and
 *   answers it over REST, so the next request queues a new command;
 * - terminate: reports a scan holding a malicious hash over REST, then waits for the `terminate`
 *   frame of that scan and answers it over TCP.
 *
 * Latency is from sending the request to the frame's arrival. Before every request each device
 * waits a random 0..JITTER_MS, so requests land at random points of tcp-commander's sweep. A frame
 * whose commandId arrived before counts as a duplicate. Prints one JSON line:
 * { phase, latencies: { scan: [ms...], terminate: [ms...] }, duplicates, broadcastPublished,
 * eventsPublished }: messages published to `window.broadcast` and `window.events` during the
 * requests, from the RabbitMQ management API (its stats lag by up to 5 s, hence the waits).
 *
 *   API_URL=http://localhost:3000/api TCP_PORT=4001 DEVICES=10 REQUESTS=6 PHASE=cross \
 *     node tools/perf/tcp-command-latency.mjs
 *
 * Point the API's TCP_COMMANDER_URL at one tcp-commander instance and TCP_PORT at another to
 * measure delivery across instances. The API's rate limits must be off (0).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { connect } from 'node:net';

const env = process.env;
const API_URL = env.API_URL ?? 'http://localhost:3000/api';
const TCP_HOST = env.TCP_HOST ?? 'localhost';
const TCP_PORT = Number(env.TCP_PORT ?? 4000);
const DEVICES = Number(env.DEVICES ?? 10);
const REQUESTS = Number(env.REQUESTS ?? 6);
const JITTER_MS = Number(env.JITTER_MS ?? 5_000);
const KINDS = (env.KINDS ?? 'scan,terminate').split(',');
const RABBITMQ_API = env.RABBITMQ_API ?? 'http://localhost:15672/api';
const RABBITMQ_AUTH = `Basic ${Buffer.from(env.RABBITMQ_USER_PASS ?? 'window:window').toString('base64')}`;
const FRAME_TIMEOUT_MS = 30_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const inMinutes = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();

async function api(method, path, body) {
  const response = await fetch(`${API_URL}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) {
    throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  }
  return response.status === 204 ? undefined : response.json();
}

async function publishCount(exchangeName) {
  try {
    const response = await fetch(`${RABBITMQ_API}/exchanges/%2F/${exchangeName}`, {
      headers: { authorization: RABBITMQ_AUTH },
    });
    const exchange = await response.json();
    return exchange.message_stats?.publish_in ?? 0;
  } catch {
    return Number.NaN;
  }
}

class Device {
  constructor() {
    this.uuid = randomUUID();
    this.partialLine = '';
    this.waiters = new Set();
    this.seenCommandIds = new Set();
    this.duplicates = 0;
    this.frames = [];
  }

  async connect() {
    this.socket = connect(TCP_PORT, TCP_HOST);
    this.socket.setNoDelay(true);
    await new Promise((resolve, reject) => {
      this.socket.once('connect', resolve);
      this.socket.once('error', reject);
    });
    this.socket.on('data', (chunk) => this.receive(chunk));
    this.send({ type: 'hello', endpointUuid: this.uuid, nextExpectedAt: inMinutes(60) });
    await this.waitFor((frame) => frame.type === 'welcome');
  }

  send(frame) {
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  receive(chunk) {
    const arrivedAt = performance.now();
    const lines = (this.partialLine + chunk.toString()).split('\n');
    this.partialLine = lines.pop() ?? '';
    for (const line of lines.filter(Boolean)) {
      const frame = JSON.parse(line);
      if (frame.commandId && (frame.type === 'scan' || frame.type === 'terminate')) {
        if (this.seenCommandIds.has(frame.commandId)) {
          this.duplicates += 1;
        }
        this.seenCommandIds.add(frame.commandId);
      }
      this.frames.push({ frame, arrivedAt });
    }
    for (const wake of this.waiters) {
      wake();
    }
  }

  /** Resolves with the arrival time of the first received frame matching `match`, and takes it. */
  async waitFor(match) {
    const deadline = performance.now() + FRAME_TIMEOUT_MS;
    for (;;) {
      const index = this.frames.findIndex(({ frame }) => match(frame));
      if (index >= 0) {
        const [{ frame, arrivedAt }] = this.frames.splice(index, 1);
        return { frame, arrivedAt };
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new Error(`No matching frame for ${this.uuid} within ${FRAME_TIMEOUT_MS} ms`);
      }
      await new Promise((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, remaining);
        this.waiters.add(wake);
      });
    }
  }

  close() {
    this.socket?.destroy();
  }
}

async function scanOnce(device) {
  // A scan answered just now may still be open: its report closes it asynchronously.
  for (;;) {
    await sleep(Math.random() * JITTER_MS);
    const sentAt = performance.now();
    const { commandId, alreadyPending } = await api('POST', `/endpoints/${device.uuid}/scan`);
    if (alreadyPending) {
      continue;
    }
    const { arrivedAt } = await device.waitFor(
      (frame) => frame.type === 'scan' && frame.commandId === commandId,
    );
    await api('POST', '/scan-results', {
      scanId: randomUUID(),
      endpointUuid: device.uuid,
      commandId,
      hashes: [],
      nextExpectedAt: inMinutes(60),
    });
    return arrivedAt - sentAt;
  }
}

async function terminateOnce(device, maliciousHash) {
  await sleep(Math.random() * JITTER_MS);
  const scanId = randomUUID();
  const sentAt = performance.now();
  await api('POST', '/scan-results', {
    scanId,
    endpointUuid: device.uuid,
    hashes: [maliciousHash],
    nextExpectedAt: inMinutes(60),
  });
  const { frame, arrivedAt } = await device.waitFor(
    (candidate) => candidate.type === 'terminate' && candidate.scanId === scanId,
  );
  device.send({
    type: 'terminate_result',
    commandId: frame.commandId,
    scanId,
    results: [{ hash: maliciousHash, status: 'eliminated' }],
  });
  await device.waitFor((ack) => ack.type === 'ack' && ack.ref === frame.commandId);
  return arrivedAt - sentAt;
}

async function main() {
  const maliciousHash = randomBytes(16).toString('hex');
  await api('POST', '/malicious-hashes', { hash: maliciousHash, description: 'perf benchmark' });
  // hash-analyzer reloads the list on its broadcast, which the management stats show within 5 s.
  await sleep(6_000);

  const devices = Array.from({ length: DEVICES }, () => new Device());
  await Promise.all(devices.map((device) => device.connect()));
  const before = [await publishCount('window.broadcast'), await publishCount('window.events')];

  const latencies = {};
  for (const kind of KINDS) {
    latencies[kind] = [];
    await Promise.all(
      devices.map(async (device) => {
        for (let i = 0; i < REQUESTS; i++) {
          const ms =
            kind === 'scan' ? await scanOnce(device) : await terminateOnce(device, maliciousHash);
          latencies[kind].push(Math.round(ms * 10) / 10);
        }
      }),
    );
  }

  // Late duplicates would arrive within a sweep; management stats refresh every 5 s.
  await sleep(6_000);
  const after = [await publishCount('window.broadcast'), await publishCount('window.events')];
  for (const device of devices) {
    device.close();
  }
  await api('DELETE', `/malicious-hashes/${maliciousHash}`).catch(() => undefined);

  console.log(
    JSON.stringify({
      phase: env.PHASE ?? '',
      variant: env.VARIANT ?? '',
      latencies,
      duplicates: devices.reduce((sum, device) => sum + device.duplicates, 0),
      broadcastPublished: after[0] - before[0],
      eventsPublished: after[1] - before[1],
    }),
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
