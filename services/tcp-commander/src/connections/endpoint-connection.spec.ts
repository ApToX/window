import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { Logger } from '@nestjs/common';
import { type ConnectionHandlers, EndpointConnection } from './endpoint-connection.js';

/** Just enough of a `net.Socket` for the connection's flow control and timers. */
class FakeSocket extends EventEmitter {
  destroyed = false;
  writable = true;
  paused = false;
  idleTimeoutMs = 0;
  setKeepAlive = vi.fn();
  setNoDelay = vi.fn();
  write = vi.fn();
  end = vi.fn();
  pause = vi.fn(() => (this.paused = true));
  resume = vi.fn(() => (this.paused = false));
  isPaused = () => this.paused;
  setTimeout = vi.fn((ms: number) => (this.idleTimeoutMs = ms));
  destroy = vi.fn(() => (this.destroyed = true));
}

const logger = { warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const limits = { helloTimeoutMs: 10_000, idleTimeoutMs: 0, stallTimeoutMs: 30_000 };

function open(
  onLine: ConnectionHandlers['onLine'],
  connectionLimits = limits,
): { socket: FakeSocket; connection: EndpointConnection } {
  const socket = new FakeSocket();
  const connection = new EndpointConnection(
    socket as unknown as Socket,
    logger,
    64 * 1024,
    { onLine, onClose: () => undefined },
    connectionLimits,
  );
  return { socket, connection };
}

describe('EndpointConnection', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops reading while too many frames wait, and reads again once they are handled', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const { socket } = open(() => blocked);

    socket.emit('data', Buffer.from('{}\n'.repeat(40)));

    expect(socket.pause).toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(socket.paused).toBe(false));
  });

  it('stops reading a device that sends bad frames faster than it reads the errors', async () => {
    const { socket } = open((connection) => connection.reject('bad frame'));

    for (let frame = 0; frame < 40; frame++) {
      socket.emit('data', Buffer.from('x\n'));
      await new Promise((resolve) => setImmediate(resolve));
    }

    // The error frames are never written out (no write callback), so their tasks stay pending.
    expect(socket.pause).toHaveBeenCalled();
  });

  it('destroys a connection whose write is not taken within the stall timeout', async () => {
    vi.useFakeTimers();
    const { socket, connection } = open((connection) => connection.reject('bad frame'));
    connection.helloReceived();
    socket.emit('data', Buffer.from('x\n'));

    await vi.advanceTimersByTimeAsync(limits.stallTimeoutMs - 1);
    expect(socket.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(socket.destroy).toHaveBeenCalled();
  });

  it('keeps a connection while its frame waits on a slow dependency, not on the device', async () => {
    vi.useFakeTimers();
    const { socket, connection } = open(() => new Promise<void>(() => undefined));
    connection.helloReceived();
    socket.emit('data', Buffer.from('{}\n'));

    await vi.advanceTimersByTimeAsync(limits.stallTimeoutMs * 2);

    expect(socket.destroy).not.toHaveBeenCalled();
  });

  it('keeps a connection whose tasks finish in time', async () => {
    vi.useFakeTimers();
    const { socket, connection } = open(() => Promise.resolve());
    connection.helloReceived();
    socket.emit('data', Buffer.from('{}\n'));

    await vi.advanceTimersByTimeAsync(limits.stallTimeoutMs * 2);

    expect(socket.destroy).not.toHaveBeenCalled();
  });

  it('skips rejecting frames once the socket is gone', async () => {
    const { socket, connection } = open(() => Promise.resolve());
    socket.destroyed = true;
    vi.mocked(logger.warn).mockClear();

    await connection.reject('bad frame');

    expect(socket.write).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('keeps reading while only a few frames wait', () => {
    const { socket } = open(() => new Promise<void>(() => undefined));

    socket.emit('data', Buffer.from('{}\n'.repeat(8)));

    expect(socket.pause).not.toHaveBeenCalled();
  });

  it('destroys a connection that sends no hello in time', () => {
    vi.useFakeTimers();
    const { socket } = open(() => Promise.resolve());

    vi.advanceTimersByTime(limits.helloTimeoutMs);

    expect(socket.destroy).toHaveBeenCalled();
  });

  it('keeps a connection that said hello in time', () => {
    vi.useFakeTimers();
    const { socket, connection } = open(() => Promise.resolve());

    connection.helloReceived();
    vi.advanceTimersByTime(limits.helloTimeoutMs);

    expect(socket.destroy).not.toHaveBeenCalled();
  });

  it('stops the hello deadline once the socket closed', () => {
    vi.useFakeTimers();
    const { socket } = open(() => Promise.resolve());

    socket.emit('close');

    expect(vi.getTimerCount()).toBe(0);
  });

  it('destroys a connection silent for longer than the idle timeout, when one is set', () => {
    const { socket } = open(() => Promise.resolve(), { ...limits, idleTimeoutMs: 60_000 });

    expect(socket.idleTimeoutMs).toBe(60_000);
    socket.emit('timeout');

    expect(socket.destroy).toHaveBeenCalled();
  });

  it('does not count time spent paused for backpressure as idle', () => {
    const { socket } = open(() => Promise.resolve(), { ...limits, idleTimeoutMs: 60_000 });
    socket.paused = true;

    socket.emit('timeout');

    expect(socket.destroy).not.toHaveBeenCalled();
    expect(socket.setTimeout).toHaveBeenCalledTimes(2); // re-armed
  });

  it('has no idle timeout by default', () => {
    const { socket } = open(() => Promise.resolve());

    expect(socket.setTimeout).not.toHaveBeenCalled();
  });
});
