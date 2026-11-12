import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import type { WindowFrame } from '@window/contracts';

const TCP_HOST = process.env.E2E_TCP_HOST ?? 'localhost';
const TCP_PORT = Number(process.env.E2E_TCP_PORT ?? 4000);

type FrameOf<T extends WindowFrame['type']> = Extract<WindowFrame, { type: T }>;

/**
 * A test endpoint device on Window's TCP channel (newline-delimited JSON). Commands arrive here;
 * scan reports go over REST (see `api.ts`), elimination answers over this connection.
 */
export class EndpointDevice {
  readonly uuid: string;
  private socket?: Socket;
  private buffer = '';
  private readonly frames: WindowFrame[] = [];
  /** Lines from Window that are not JSON; `next` fails on them instead of the worker crashing. */
  private readonly garbled: string[] = [];
  private readonly waiters = new Set<() => void>();
  private whenClosed?: Promise<void>;

  constructor(uuid: string = randomUUID()) {
    this.uuid = uuid;
  }

  /** Connects and says hello; resolves once Window welcomed the endpoint. */
  async connect(nextExpectedAt?: string): Promise<void> {
    await this.open();
    this.send({ type: 'hello', endpointUuid: this.uuid, nextExpectedAt });
    await this.next('welcome');
  }

  /** Opens the TCP connection without saying hello. */
  async open(): Promise<void> {
    const socket = connect(TCP_PORT, TCP_HOST);
    this.socket = socket;
    socket.setNoDelay(true);
    this.whenClosed = new Promise((resolve) => socket.once('close', () => resolve()));
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    // A reset by Window ends in `close` too; without a listener it would crash the test worker.
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      const lines = (this.buffer + chunk.toString()).split('\n');
      this.buffer = lines.pop() ?? '';
      for (const line of lines.filter(Boolean)) {
        try {
          this.frames.push(JSON.parse(line) as WindowFrame);
        } catch {
          this.garbled.push(line);
        }
      }
      this.waiters.forEach((wake) => wake());
    });
  }

  /** Resolves once the connection is closed, by either side. */
  closed(): Promise<void> {
    return this.whenClosed ?? Promise.resolve();
  }

  /** Writes raw bytes, for frames split or shaped in ways `send` cannot. */
  write(data: string | Uint8Array): Promise<void> {
    return new Promise((resolve) => this.socket?.write(data, () => resolve()));
  }

  send(frame: object): void {
    this.socket?.write(`${JSON.stringify(frame)}\n`);
  }

  /** Waits for the next frame of a type, skipping others (such as acks). */
  async next<T extends WindowFrame['type']>(type: T, timeoutMs = 20_000): Promise<FrameOf<T>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.garbled.length > 0) {
        throw new Error(`Window sent a line that is not JSON: ${this.garbled[0]}`);
      }
      const index = this.frames.findIndex((frame) => frame.type === type);
      if (index >= 0) {
        return this.frames.splice(index, 1)[0] as FrameOf<T>;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(`No ${type} frame for ${this.uuid} within ${timeoutMs} ms`);
      }
      // One waiter per call, so concurrent `next` calls (e.g. for scan and terminate) all wake.
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        this.waiters.add(wake);
      });
    }
  }

  /** Frames of a type received so far and not consumed by `next`. */
  received<T extends WindowFrame['type']>(type: T): FrameOf<T>[] {
    return this.frames.filter((frame): frame is FrameOf<T> => frame.type === type);
  }

  async disconnect(): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      return;
    }
    await new Promise<void>((resolve) => {
      // Window should close its side after our FIN; if it does not, stop waiting and reset.
      const timer = setTimeout(() => socket.destroy(), 5_000);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.end();
    });
  }
}
