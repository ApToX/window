import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import type { Logger } from '@nestjs/common';
import type { WindowFrame } from '@window/contracts';
import { FrameDecoder } from './endpoint-protocol.js';

export interface ConnectionHandlers {
  /** One complete line from the endpoint; runs on the connection's queue, after earlier ones. */
  onLine(connection: EndpointConnection, line: string): Promise<void>;
  /** The socket closed, for whatever reason. */
  onClose(connection: EndpointConnection): void;
}

export interface ConnectionLimits {
  /** The connection is destroyed unless `helloReceived` is called within this time. */
  helloTimeoutMs: number;
  /** The connection is destroyed after this long without traffic; 0 never destroys it. */
  idleTimeoutMs: number;
  /** The connection is destroyed when one task, with its writes, takes longer than this. */
  stallTimeoutMs: number;
}

/** Above this many waiting tasks the socket stops reading; it reads again at half of it. */
const MAX_PENDING_TASKS = 32;

/** One endpoint device's TCP connection: its identity, its socket, its framing and task queue. */
export class EndpointConnection {
  /** Distinguishes this connection from the endpoint's earlier and later ones in events. */
  readonly id = randomUUID();
  /** Set by `hello`. */
  endpointUuid?: string;
  /** Frames and deliveries of one connection run one after another, in order. */
  private taskQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly socket: Socket,
    private readonly logger: Logger,
    maxFrameBytes: number,
    handlers: ConnectionHandlers,
    private readonly limits: ConnectionLimits,
  ) {
    socket.setKeepAlive(true, 30_000);
    socket.setNoDelay(true);

    const decoder = new FrameDecoder(maxFrameBytes);
    socket.on('data', (chunk) => {
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch (error) {
        this.rejectAndClose((error as Error).message);
        return;
      }
      for (const line of lines) {
        this.runInOrder(() => handlers.onLine(this, line));
      }
    });
    socket.on('error', (error) => logger.warn(`Socket error: ${error.message}`));
    socket.on('close', () => {
      clearTimeout(this.helloDeadline);
      handlers.onClose(this);
    });

    this.helloDeadline = setTimeout(() => {
      logger.warn(`No hello within ${limits.helloTimeoutMs} ms, closing the connection`);
      this.destroy();
    }, limits.helloTimeoutMs).unref();
    if (limits.idleTimeoutMs > 0) {
      socket.setTimeout(limits.idleTimeoutMs);
      socket.on('timeout', () => {
        // Not reading because of backpressure is not the device's silence; the stall timeout
        // reaps a queue that stays stuck.
        if (socket.isPaused()) {
          socket.setTimeout(limits.idleTimeoutMs);
          return;
        }
        logger.warn(`${this.endpointUuid ?? 'Unidentified'} idle for ${limits.idleTimeoutMs} ms`);
        this.destroy();
      });
    }
  }

  /** Tasks queued by `runInOrder` and not finished yet. */
  private pendingTasks = 0;
  private readonly helloDeadline: NodeJS.Timeout;

  /** Stops the hello deadline: the connection said hello in time. */
  helloReceived(): void {
    clearTimeout(this.helloDeadline);
  }

  /** True once the socket is gone: its `close` event has run or is about to. */
  get closed(): boolean {
    return this.socket.destroyed;
  }

  /**
   * Runs `task` after the connection's earlier tasks, even if the socket closed meanwhile.
   * A failed task is logged and does not stop the ones queued after it.
   */
  runInOrder(task: () => Promise<void>): void {
    // Backpressure: a device sending faster than its frames are handled is not read meanwhile.
    if (++this.pendingTasks > MAX_PENDING_TASKS) {
      this.socket.pause();
    }
    this.taskQueue = this.taskQueue
      .then(() => this.withStallDeadline(task))
      .catch((error: unknown) => this.logger.error('Connection task failed', String(error)))
      .finally(() => {
        if (--this.pendingTasks <= MAX_PENDING_TASKS / 2 && this.socket.isPaused()) {
          this.socket.resume();
        }
      });
  }

  /**
   * Runs one task; destroys the socket if it takes longer than the stall timeout, e.g. a write to a
   * device that stopped reading. Destroying fails the pending writes, so the queue moves on.
   */
  private async withStallDeadline(task: () => Promise<void>): Promise<void> {
    const deadline = setTimeout(() => {
      this.logger.warn(
        `${this.endpointUuid ?? 'Unidentified'} stalled for ${this.limits.stallTimeoutMs} ms, closing the connection`,
      );
      this.destroy();
    }, this.limits.stallTimeoutMs).unref();
    try {
      await task();
    } finally {
      clearTimeout(deadline);
    }
  }

  /** Resolves false instead of throwing when the connection can no longer be written to. */
  send(frame: WindowFrame): Promise<boolean> {
    if (this.socket.destroyed || !this.socket.writable) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      this.socket.write(`${JSON.stringify(frame)}\n`, (error) => resolve(!error));
    });
  }

  /**
   * Answers a frame Window will not take with an `error` frame; the connection stays open.
   * Resolves once written, so a device that does not read its errors is paused by backpressure.
   * Does nothing once the socket is gone.
   */
  async reject(message: string): Promise<void> {
    if (this.closed) {
      return;
    }
    this.logger.warn(`Protocol error from ${this.endpointUuid ?? 'unidentified'}: ${message}`);
    await this.send({ type: 'error', message });
  }

  /** Like `reject`, then closes it: destroyed after 1 s, as `end()` waits for the device's FIN. */
  rejectAndClose(message: string): void {
    void this.reject(message);
    this.socket.end();
    setTimeout(() => this.destroy(), 1_000).unref();
  }

  destroy(): void {
    this.socket.destroy();
  }
}
