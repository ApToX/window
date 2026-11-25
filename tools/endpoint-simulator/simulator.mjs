#!/usr/bin/env node
/**
 * Endpoint device simulator: the test client standing in for real endpoints (out of scope).
 *
 * Each simulated endpoint:
 * - keeps a TCP connection to tcp-commander (it is active while connected) and says `hello`
 *   with its next expected time;
 * - reports scan results over REST on its own schedule, retrying the same scanId until accepted;
 * - answers a `scan` command with a REST report carrying the command's id, and `terminate` with
 *   a `terminate_result` frame, resent until Window acknowledges it;
 * - some are "flaky": they disconnect and go silent after a few reports, so they turn unstable,
 *   then inactive.
 *
 * No dependencies; Node 22+.
 *   API_URL=http://localhost:3000/api TCP_HOST=localhost TCP_PORT=4000 node simulator.mjs
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { connect } from 'node:net';

const env = process.env;
const API_URL = env.API_URL ?? 'http://localhost:3000/api';
const TCP_HOST = env.TCP_HOST ?? 'localhost';
const TCP_PORT = Number(env.TCP_PORT ?? 4000);
const ENDPOINTS = Number(env.ENDPOINTS ?? 5);
const INTERVAL_MS = Number(env.INTERVAL_MS ?? 15_000);
const MALICIOUS_RATIO = Number(env.MALICIOUS_RATIO ?? 0.3);
const FLAKY_RATIO = Number(env.FLAKY_RATIO ?? 0.25);
const ONCE = env.ONCE === '1';

/** Same as hash-analyzer's seed list, so some reports contain threats. */
const KNOWN_MALICIOUS = [
  '44d88612fea8a8f36de82e1278abb02f',
  '3395856ce81f2b7382dee72602f798b642f14140',
  '275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f',
  'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90',
  '0f9e8d7c6b5a49382716051f0e9d8c7b6a5948372615041f3e2d1c0b9a897867',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pick = (list) => list[Math.floor(Math.random() * list.length)];

function executedHashes() {
  const hashes = Array.from({ length: 2 + Math.floor(Math.random() * 6) }, () =>
    randomBytes(32).toString('hex'),
  );
  if (Math.random() < MALICIOUS_RATIO) {
    hashes.push(pick(KNOWN_MALICIOUS));
  }
  return hashes;
}

class SimulatedEndpoint {
  constructor(index) {
    this.uuid = randomUUID();
    this.name = `endpoint-${index}`;
    this.flaky = !ONCE && Math.random() < FLAKY_RATIO;
    this.reportsLeft = this.flaky ? 2 + Math.floor(Math.random() * 3) : Infinity;
    /** TCP frames sent but not yet acknowledged, by ref; resent after a reconnect. */
    this.unacked = new Map();
    this.socket = undefined;
    this.stopped = false;
  }

  log(message) {
    console.log(`${new Date().toISOString()} ${this.name} ${this.uuid.slice(0, 8)} ${message}`);
  }

  nextExpectedAt() {
    return new Date(Date.now() + INTERVAL_MS).toISOString();
  }

  async run() {
    if (ONCE) {
      await this.reportOverRest();
      return;
    }
    // Registered by whichever comes first; usually the TCP hello.
    this.connectTcp();
    await this.reportOverRest();

    while (!this.stopped) {
      await sleep(INTERVAL_MS * (0.8 + Math.random() * 0.2));
      if (--this.reportsLeft <= 0) {
        this.log('goes silent (flaky endpoint)');
        this.stopped = true;
        this.socket?.destroy();
        return;
      }
      await this.reportOverRest();
    }
  }

  /** Reports a scan on schedule, or (with `commandId`) answers a `scan` command. */
  async reportOverRest(commandId) {
    const body = {
      scanId: randomUUID(),
      commandId,
      endpointUuid: this.uuid,
      hashes: executedHashes(),
      nextExpectedAt: this.nextExpectedAt(),
    };

    for (let attempt = 1; ; attempt += 1) {
      let retryAfterMs = 0;
      try {
        const response = await fetch(`${API_URL}/scan-results`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        if (response.ok) {
          this.log(
            `REST report accepted (${body.hashes.length} hashes)${commandId ? ', answering scan' : ''}`,
          );
          return;
        }
        // 429 (rate limit) is retried like 503, no sooner than Retry-After.
        if (response.status < 500 && response.status !== 429) {
          this.log(`REST report rejected ${response.status}: ${await response.text()}`);
          return;
        }
        retryAfterMs = Number(response.headers.get('retry-after') ?? 0) * 1000 || 0;
        this.log(`REST report not accepted (${response.status}), retrying`);
      } catch (error) {
        this.log(`REST report failed (${error.cause?.code ?? error.message}), retrying`);
      }
      // Same scanId every time, so Window recognises a duplicate.
      await sleep(Math.max(retryAfterMs, Math.min(30_000, 1_000 * 2 ** attempt)));
    }
  }

  connectTcp(attempt = 0) {
    if (this.stopped) {
      return;
    }
    const socket = connect(TCP_PORT, TCP_HOST);
    this.socket = socket;
    let buffer = '';

    socket.on('connect', () => {
      attempt = 0;
      this.send({ type: 'hello', endpointUuid: this.uuid, nextExpectedAt: this.nextExpectedAt() });
    });
    socket.on('data', (chunk) => {
      const lines = (buffer + chunk.toString()).split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines.filter(Boolean)) {
        this.onFrame(JSON.parse(line));
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      if (!this.stopped) {
        const delay = Math.min(30_000, 1_000 * 2 ** attempt);
        setTimeout(() => this.connectTcp(attempt + 1), delay);
      }
    });
  }

  send(frame) {
    this.socket?.write(`${JSON.stringify(frame)}\n`);
  }

  /** Sends a report and remembers it until Window acknowledges it. */
  sendReport(ref, frame) {
    this.unacked.set(ref, frame);
    this.send(frame);
  }

  onFrame(frame) {
    switch (frame.type) {
      case 'welcome':
        this.log('TCP connected');
        for (const pending of this.unacked.values()) {
          this.send(pending);
        }
        break;

      case 'scan':
        // Commands arrive over TCP; the answer goes over REST.
        this.log('TCP scan requested');
        void this.reportOverRest(frame.commandId);
        break;

      case 'terminate':
        this.log(`TCP terminate ${frame.hashes.length} file(s)`);
        this.sendReport(frame.commandId, {
          type: 'terminate_result',
          commandId: frame.commandId,
          scanId: frame.scanId,
          results: frame.hashes.map((hash) => ({
            hash,
            status: Math.random() < 0.9 ? 'eliminated' : 'failed',
          })),
          nextExpectedAt: this.nextExpectedAt(),
        });
        break;

      case 'ack':
        this.unacked.delete(frame.ref);
        break;

      case 'error':
        this.log(`TCP error: ${frame.message}`);
        if (frame.ref && this.unacked.has(frame.ref)) {
          const pending = this.unacked.get(frame.ref);
          setTimeout(() => this.send(pending), 5_000);
        }
        break;
    }
  }
}

console.log(`Simulating ${ENDPOINTS} endpoints against ${API_URL} and ${TCP_HOST}:${TCP_PORT}`);
await Promise.all(
  Array.from({ length: ENDPOINTS }, (_, index) => new SimulatedEndpoint(index + 1).run()),
);
