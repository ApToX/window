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
  /** Bytes after the last newline: the start of a frame whose end has not arrived yet. */
  private partialLine = '';
  /** Frames received and not yet taken by `next`, oldest first. */
  private readonly receivedFrames: WindowFrame[] = [];
  /** Lines from Window that are not JSON; `next` fails on them instead of the worker crashing. */
  private readonly nonJsonLines: string[] = [];
  /** Wakes every pending `next` call when new data arrives. */
  private readonly frameWaiters = new Set<() => void>();
  private closedPromise?: Promise<void>;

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
    this.closedPromise = new Promise((resolve) => socket.once('close', () => resolve()));

    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });

    // A reset by Window ends in `close` too; without a listener it would crash the test worker.
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => this.receive(chunk));
  }

  /** Resolves once the connection is closed, by either side. */
  closed(): Promise<void> {
    return this.closedPromise ?? Promise.resolve();
  }

  /** Writes raw bytes, for frames split or shaped in ways `send` cannot. */
  write(data: string | Uint8Array): Promise<void> {
    return new Promise((resolve) => this.socket?.write(data, () => resolve()));
  }

  /** Sends one frame. Typed loosely on purpose: tests also send frames Window must refuse. */
  send(frame: object): void {
    this.socket?.write(`${JSON.stringify(frame)}\n`);
  }

  /** Waits for the next frame of a type, skipping others (such as acks). */
  async next<T extends WindowFrame['type']>(type: T, timeoutMs = 20_000): Promise<FrameOf<T>> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      if (this.nonJsonLines.length > 0) {
        throw new Error(`Window sent a line that is not JSON: ${this.nonJsonLines[0]}`);
      }

      const frame = this.takeFrame(type);
      if (frame) {
        return frame;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`No ${type} frame for ${this.uuid} within ${timeoutMs} ms`);
      }
      await this.waitForData(remainingMs);
    }
  }

  /** Frames of a type received so far and not consumed by `next`. */
  received<T extends WindowFrame['type']>(type: T): FrameOf<T>[] {
    return this.receivedFrames.filter((frame): frame is FrameOf<T> => frame.type === type);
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

  /** TCP has no message boundaries: one chunk can hold part of a frame or several frames. */
  private receive(chunk: Buffer | string): void {
    const lines = (this.partialLine + chunk.toString()).split('\n');
    this.partialLine = lines.pop() ?? '';

    for (const line of lines) {
      if (line === '') {
        continue;
      }
      try {
        this.receivedFrames.push(JSON.parse(line) as WindowFrame);
      } catch {
        this.nonJsonLines.push(line);
      }
    }

    for (const wake of this.frameWaiters) {
      wake();
    }
  }

  /** Removes and returns the oldest received frame of a type, if there is one. */
  private takeFrame<T extends WindowFrame['type']>(type: T): FrameOf<T> | undefined {
    const index = this.receivedFrames.findIndex((frame) => frame.type === type);
    if (index < 0) {
      return undefined;
    }
    const [frame] = this.receivedFrames.splice(index, 1);
    return frame as FrameOf<T>;
  }

  /**
   * Resolves on the next data or after `timeoutMs`. One waiter per call, so concurrent `next`
   * calls (e.g. one for `scan` and one for `terminate`) all wake.
   */
  private waitForData(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.frameWaiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, timeoutMs);
      this.frameWaiters.add(wake);
    });
  }
}
