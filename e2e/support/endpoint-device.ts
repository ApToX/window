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
  private notify?: () => void;

  constructor(uuid: string = randomUUID()) {
    this.uuid = uuid;
  }

  /** Connects and says hello; resolves once Window welcomed the endpoint. */
  async connect(nextExpectedAt?: string): Promise<void> {
    const socket = connect(TCP_PORT, TCP_HOST);
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.on('data', (chunk) => {
      const lines = (this.buffer + chunk.toString()).split('\n');
      this.buffer = lines.pop() ?? '';
      this.frames.push(...lines.filter(Boolean).map((line) => JSON.parse(line) as WindowFrame));
      this.notify?.();
    });

    this.send({ type: 'hello', endpointUuid: this.uuid, nextExpectedAt });
    await this.next('welcome');
  }

  send(frame: object): void {
    this.socket?.write(`${JSON.stringify(frame)}\n`);
  }

  /** Waits for the next frame of a type, skipping others (such as acks). */
  async next<T extends WindowFrame['type']>(type: T, timeoutMs = 20_000): Promise<FrameOf<T>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.frames.findIndex((frame) => frame.type === type);
      if (index >= 0) {
        return this.frames.splice(index, 1)[0] as FrameOf<T>;
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new Error(`No ${type} frame for ${this.uuid} within ${timeoutMs} ms`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.notify = () => {
          clearTimeout(timer);
          resolve();
        };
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
      socket.once('close', () => resolve());
      socket.end();
    });
  }
}
