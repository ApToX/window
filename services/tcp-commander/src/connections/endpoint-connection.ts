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

/** One endpoint device's TCP connection: its identity, its socket, its framing and task queue. */
export class EndpointConnection {
  /** Distinguishes this connection from the endpoint's earlier and later ones in events. */
  readonly id = randomUUID();
  /** Set by `hello`. */
  endpointUuid?: string;
  /** Frames and deliveries of one connection run one after another, in order. */
  private taskQueue: Promise<void> = Promise.resolve();
  /** Set by `rejectAndClose`: nothing the endpoint sends afterwards is processed. */
  private closing = false;

  constructor(
    private readonly socket: Socket,
    private readonly logger: Logger,
    maxFrameBytes: number,
    handlers: ConnectionHandlers,
  ) {
    socket.setKeepAlive(true, 30_000);
    socket.setNoDelay(true);

    const decoder = new FrameDecoder(maxFrameBytes);
    socket.on('data', (chunk) => {
      if (this.closing) {
        return;
      }
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch (error) {
        this.rejectAndClose((error as Error).message);
        return;
      }
      for (const line of lines) {
        // A closing rejection drops every line still queued, even one received before it; the
        // endpoint resends whatever it saw no `ack` for.
        this.runInOrder(async () => {
          if (!this.closing) {
            await handlers.onLine(this, line);
          }
        });
      }
    });
    socket.on('error', (error) => logger.warn(`Socket error: ${error.message}`));
    socket.on('close', () => handlers.onClose(this));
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
    this.taskQueue = this.taskQueue
      .then(task)
      .catch((error: unknown) => this.logger.error('Connection task failed', String(error)));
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

  /** Answers a frame Window will not take with an `error` frame; the connection stays open. */
  reject(message: string): void {
    this.logger.warn(`Protocol error from ${this.endpointUuid ?? 'unidentified'}: ${message}`);
    void this.send({ type: 'error', message });
  }

  /**
   * Like `reject`, then closes the connection. The socket closes when the device answers our FIN
   * with its own (data until then is read and dropped, so no reset loses the error frame), or is
   * destroyed after a second: `end()` alone leaves it open to a device that never closes.
   */
  rejectAndClose(message: string): void {
    if (this.closing) {
      return;
    }
    this.closing = true;
    this.reject(message);
    this.socket.end();
    setTimeout(() => this.destroy(), 1_000).unref();
  }

  destroy(): void {
    this.socket.destroy();
  }
}
