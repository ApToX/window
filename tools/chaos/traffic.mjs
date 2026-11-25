/**
 * Simulated endpoint devices that follow the protocol (docs/architecture.md § 5): REST reports
 * retried with the same scanId until 202; terminate answers resent until acked; commands
 * de-duplicated by commandId; a TCP reconnect after any close.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { sleep } from './util.mjs';

const EICAR = '44d88612fea8a8f36de82e1278abb02f'; // seeded in hash-analyzer's list
const MALICIOUS_SHARE = 0.3;

export class Traffic {
  constructor({ apiUrl, tcpHost, tcpPort, endpoints }) {
    this.apiUrl = apiUrl;
    this.tcp = { host: tcpHost, port: tcpPort };
    this.endpoints = Array.from({ length: endpoints }, () => new SimulatedEndpoint(this));
    this.stats = {
      reports: 0,
      retries: 0,
      rateLimited: 0,
      scanRequests: 0,
      duplicateCommands: 0,
      reconnects: 0,
    };
    /** Problems in the simulation itself (a refused report, a garbled frame); each fails the run. */
    this.errors = [];
    this.running = false;
    /** After this time a report stops retrying and counts as never accepted. */
    this.giveUpAt = Infinity;
  }

  start() {
    this.running = true;
    this.loops = [...this.endpoints.map((endpoint) => endpoint.start()), this.requestScans()];
  }

  /** Stops new reports; reports already retrying go on until `giveUpAt`. */
  async stop(giveUpAt) {
    this.running = false;
    this.giveUpAt = giveUpAt;
    await Promise.all(this.loops);
  }

  /** Closes the TCP connections, once the checks no longer need the endpoints connected. */
  disconnect() {
    for (const endpoint of this.endpoints) endpoint.disconnect();
  }

  post(path, body) {
    return fetch(`${this.apiUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  }

  /** Asks for an on-demand scan of a random endpoint every 3 s, as a user would. */
  async requestScans() {
    while (this.running) {
      await sleep(3_000);
      const { uuid } = this.endpoints[Math.floor(Math.random() * this.endpoints.length)];
      for (let attempt = 0; attempt < 20 && this.running; attempt += 1) {
        const response = await this.post(`/endpoints/${uuid}/scan`).catch(() => undefined);
        if (response?.status === 202) {
          this.stats.scanRequests += 1;
          break;
        }
        if (response?.status === 429) {
          this.stats.rateLimited += 1;
        }
        await sleep(retryAfterMs(response, 1_000));
      }
    }
  }
}

/** The gateway's Retry-After (a 429) in ms, else `fallback`. */
function retryAfterMs(response, fallback) {
  return Number(response?.headers.get('retry-after')) * 1000 || fallback;
}

class SimulatedEndpoint {
  constructor(traffic) {
    this.traffic = traffic;
    this.uuid = randomUUID();
    /** scanId → whether it carried EICAR, for every report the API accepted. */
    this.accepted = new Map();
    this.neverAccepted = 0;
    this.answered = new Set(); // commandIds already handled
    this.unacked = new Map(); // terminate answers waiting for an ack, by commandId
    this.closed = false;
  }

  /** Connects over TCP and reports over REST about once a second until traffic stops. */
  async start() {
    this.connect();
    while (this.traffic.running) {
      await this.report();
      await sleep(700 + Math.random() * 600);
    }
  }

  connect() {
    const socket = connect(this.traffic.tcp.port, this.traffic.tcp.host);
    let buffer = '';
    this.socket = socket;
    socket.setNoDelay(true);
    socket.on('connect', () =>
      this.send({ type: 'hello', endpointUuid: this.uuid, nextExpectedAt: inAMinute() }),
    );
    socket.on('data', (chunk) => {
      const lines = (buffer + chunk.toString()).split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines.filter(Boolean)) this.receive(line);
    });
    socket.on('error', () => undefined); // a close always follows
    socket.on('close', () => {
      if (this.closed) return;
      this.traffic.stats.reconnects += 1;
      setTimeout(() => this.connect(), 300 + Math.random() * 700);
    });
  }

  send(frame) {
    if (!this.socket.destroyed) this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  /** A frame Window should never send (not JSON, or missing fields) is a failure of the run. */
  receive(line) {
    try {
      this.handle(JSON.parse(line));
    } catch (error) {
      this.traffic.errors.push(`${this.uuid}: bad frame ${line.slice(0, 80)}: ${error.message}`);
    }
  }

  handle(frame) {
    switch (frame.type) {
      case 'welcome':
        // Anything unacknowledged may have been lost with the previous connection.
        for (const answer of this.unacked.values()) this.send(answer);
        break;
      case 'terminate':
        this.answerTerminate(frame);
        break;
      case 'scan':
        this.answerScan(frame);
        break;
      case 'ack':
        this.unacked.delete(frame.ref);
        break;
      case 'error':
        // Not accepted (e.g. no broker confirm): send it again a little later.
        if (this.unacked.has(frame.ref)) {
          setTimeout(
            () => this.unacked.has(frame.ref) && this.send(this.unacked.get(frame.ref)),
            1000,
          );
        }
        break;
    }
  }

  answerTerminate({ commandId, scanId, hashes }) {
    this.countDuplicate(commandId);
    const answer = {
      type: 'terminate_result',
      commandId,
      scanId,
      results: hashes.map((hash) => ({ hash, status: 'eliminated' })),
    };
    this.unacked.set(commandId, answer);
    this.send(answer);
  }

  answerScan({ commandId }) {
    // A scan is answered once, over REST; that answer closes the command, so a repeat is ignored.
    if (this.countDuplicate(commandId)) return;
    this.report(commandId).catch((error) =>
      this.traffic.errors.push(`${this.uuid}: answering scan ${commandId}: ${error.message}`),
    );
  }

  /** Records the command as handled; true if it already was (at-least-once delivery). */
  countDuplicate(commandId) {
    const duplicate = this.answered.has(commandId);
    if (duplicate) this.traffic.stats.duplicateCommands += 1;
    this.answered.add(commandId);
    return duplicate;
  }

  /** Sends one report, or a scan command's answer, retrying with the same scanId until 202. */
  async report(commandId) {
    const malicious = Math.random() < MALICIOUS_SHARE;
    const body = {
      scanId: randomUUID(),
      commandId,
      endpointUuid: this.uuid,
      hashes: [randomBytes(16).toString('hex'), ...(malicious ? [EICAR] : [])],
      nextExpectedAt: inAMinute(),
    };
    for (let delay = 200; Date.now() <= this.traffic.giveUpAt; delay = Math.min(delay * 2, 3_000)) {
      const response = await this.traffic.post('/scan-results', body).catch(() => undefined);
      if (response?.status === 202) {
        this.traffic.stats.reports += 1;
        this.accepted.set(body.scanId, malicious);
        return;
      }
      if (response?.status === 429) {
        // The gateway's rate limit, not a fault: wait as long as it asks.
        this.traffic.stats.rateLimited += 1;
        await sleep(Math.min(retryAfterMs(response, delay), this.traffic.giveUpAt - Date.now()));
        continue;
      }
      if (response && response.status < 500) {
        throw new Error(`report refused with ${response.status}: ${await response.text()}`);
      }
      this.traffic.stats.retries += 1;
      await sleep(delay);
    }
    this.neverAccepted += 1;
  }

  disconnect() {
    this.closed = true;
    this.socket.destroy();
  }
}

const inAMinute = () => new Date(Date.now() + 60_000).toISOString();
