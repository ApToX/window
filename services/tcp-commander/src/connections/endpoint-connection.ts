import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import type { Logger } from '@nestjs/common';
import type { WindowFrame } from '@window/contracts';

/** One endpoint device's TCP connection: its identity, its socket and its task queue. */
export class EndpointConnection {
  /** Distinguishes this connection from the endpoint's earlier and later ones in events. */
  readonly id = randomUUID();
  /** Set by `hello`. */
  endpointUuid?: string;
  /** Frames and deliveries of one connection run one after another, in order. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly socket: Socket,
    private readonly logger: Logger,
  ) {
    socket.setKeepAlive(true, 30_000);
    socket.setNoDelay(true);
  }

  /** True once the socket is gone: its `close` event has run or is about to. */
  get closed(): boolean {
    return this.socket.destroyed;
  }

  /** Runs `work` after the connection's earlier tasks, even if the socket closed meanwhile. */
  serial(work: () => Promise<void>): void {
    this.queue = this.queue
      .then(work)
      .catch((error: unknown) => this.logger.error('Connection task failed', String(error)));
  }

  /** Resolves false instead of throwing when the connection can no longer be written to. */
  send(frame: WindowFrame): Promise<boolean> {
    if (this.socket.destroyed || !this.socket.writable) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) =>
      this.socket.write(`${JSON.stringify(frame)}\n`, (error) => resolve(!error)),
    );
  }

  /** Answers a protocol violation with an `error` frame, closing the connection if asked. */
  reject(message: string, close = false): void {
    this.logger.warn(`Protocol error from ${this.endpointUuid ?? 'unidentified'}: ${message}`);
    void this.send({ type: 'error', message });
    if (close) {
      this.socket.end();
    }
  }

  destroy(): void {
    this.socket.destroy();
  }
}
