import { createServer, type AddressInfo, type Server } from 'node:net';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  type ConnectionsPresentEvent,
  CommunicationType,
  type EndpointFrame,
  MAX_PRESENT_CONNECTIONS,
  ROUTING_KEY,
  scanReceivedMessageId,
  scanReceivedRoutingKey,
  toScanReceivedEvent,
} from '@window/contracts';
import { MessageBus, NonRetryableError } from '@window/messaging';
import {
  type Command,
  CommandsRepository,
  toCommandFrame,
} from '../commands/commands.repository.js';
import { tcpCommanderConfig, type TcpCommanderConfig } from '../config/tcp-commander.config.js';
import { EndpointConnection } from './endpoint-connection.js';
import { parseEndpointFrame } from './endpoint-protocol.js';

type HelloFrame = Extract<EndpointFrame, { type: 'hello' }>;
type ReportFrame = Exclude<EndpointFrame, HelloFrame>;
type ScanResultFrame = Extract<EndpointFrame, { type: 'scan_result' }>;
type TerminateResultFrame = Extract<EndpointFrame, { type: 'terminate_result' }>;

/**
 * TCP server endpoint devices keep a connection open to.
 *
 * The endpoint dials in (so it can sit behind NAT) and says `hello`; Window then pushes `scan` and
 * `terminate` commands over that connection. A report is acknowledged to the endpoint only after
 * RabbitMQ confirmed it, so the endpoint can resend anything unacknowledged.
 *
 * An endpoint is active while connected, so connections are published: `endpoint.connected` on
 * `hello` (refused if it cannot be published), `endpoint.disconnected` on close, and every
 * `presenceIntervalMs` a `connections.present` lease that expires if this instance dies.
 */
@Injectable()
export class EndpointConnectionsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(EndpointConnectionsService.name);
  /** The connection this instance holds for each endpoint, keyed by endpoint uuid. */
  private readonly connections = new Map<string, EndpointConnection>();
  /** With or without `hello`, so shutdown can close them all. */
  private readonly openConnections = new Set<EndpointConnection>();
  private readonly registering = new Set<string>();
  private readonly deliveryQueued = new WeakSet<EndpointConnection>();
  private sweeping = false;
  /** Hellos waiting for the next read of open commands, which starts after the last one. */
  private nextHelloRead?: {
    endpointUuids: string[];
    due: Promise<Map<string, Command[]> | undefined>;
  };
  private lastHelloRead: Promise<unknown> = Promise.resolve();
  private server?: Server;
  private sweepTimer?: NodeJS.Timeout;
  private presenceTimer?: NodeJS.Timeout;

  constructor(
    @Inject(tcpCommanderConfig.KEY) private readonly config: TcpCommanderConfig,
    private readonly commands: CommandsRepository,
    private readonly bus: MessageBus,
  ) {}

  /** Runs after MessagingModule's bootstrap (a deeper module), so the bus is already up. */
  async onApplicationBootstrap(): Promise<void> {
    const port = await this.listen();
    this.logger.log(`Accepting endpoint connections on TCP ${port}`);
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.sweepTimer);
    clearInterval(this.presenceTimer);
    for (const connection of this.openConnections) {
      connection.destroy();
    }

    const server = this.server;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** Starts accepting endpoints; resolves with the bound port (useful with port 0 in tests). */
  async listen(port = this.config.tcpPort): Promise<number> {
    const server = createServer((socket) => {
      const connection = new EndpointConnection(
        socket,
        this.logger,
        this.config.maxFrameBytes,
        {
          onLine: (connection, line) => this.handleLine(connection, line),
          onClose: (connection) => this.onConnectionClosed(connection),
        },
        this.config,
      );
      this.openConnections.add(connection);
    });
    server.maxConnections = this.config.maxConnections;
    this.server = server;
    await new Promise<void>((resolve) => server.listen(port, resolve));

    this.sweepTimer = setInterval(() => void this.sweepDueCommands(), this.config.sweepIntervalMs);
    this.presenceTimer = setInterval(
      () => void this.announcePresence(),
      this.config.presenceIntervalMs,
    );
    return (server.address() as AddressInfo).port;
  }

  isConnected(endpointUuid: string): boolean {
    return this.connections.has(endpointUuid);
  }

  /**
   * Queues a send of the endpoint's due commands if this instance holds its connection; does
   * nothing otherwise. Returns at once: the send runs after the connection's earlier tasks.
   */
  deliverPending(endpointUuid: string): void {
    const connection = this.connections.get(endpointUuid);
    // One waiting delivery covers every command stored before it starts, so sweeps during a slow
    // database do not pile up.
    if (!connection || this.deliveryQueued.has(connection)) {
      return;
    }
    this.deliveryQueued.add(connection);
    connection.runInOrder(() => {
      this.deliveryQueued.delete(connection);
      return this.deliverDueCommands(connection, endpointUuid, this.config.resendAfterMs);
    });
  }

  /** Extends the lease of every connection this instance holds. */
  async announcePresence(): Promise<void> {
    if (this.connections.size === 0) {
      return;
    }

    const announcedAt = new Date();
    const heldConnections: ConnectionsPresentEvent['connections'] = [];
    for (const [endpointUuid, connection] of this.connections) {
      heldConnections.push({ endpointUuid, connectionId: connection.id });
    }

    for (let start = 0; start < heldConnections.length; start += MAX_PRESENT_CONNECTIONS) {
      const connections = heldConnections.slice(start, start + MAX_PRESENT_CONNECTIONS);
      try {
        await this.bus.publish(ROUTING_KEY.ConnectionsPresent, {
          at: announcedAt.toISOString(),
          connectedUntil: this.leaseEndingAfter(announcedAt),
          connections,
        });
      } catch (error) {
        this.logger.warn(`Could not announce ${connections.length} connections: ${String(error)}`);
      }
    }
  }

  private async handleLine(connection: EndpointConnection, line: string): Promise<void> {
    let frame: EndpointFrame;
    try {
      frame = parseEndpointFrame(line);
    } catch (error) {
      await connection.reject((error as Error).message);
      return;
    }

    if (frame.type === 'hello') {
      await this.onHello(connection, frame);
      return;
    }
    if (!connection.endpointUuid) {
      connection.rejectAndClose('Send hello first');
      return;
    }
    await this.acceptReport(connection, connection.endpointUuid, frame);
  }

  private async onHello(connection: EndpointConnection, frame: HelloFrame): Promise<void> {
    if (connection.endpointUuid) {
      await connection.reject('Already said hello');
      return;
    }

    const endpointUuid = frame.endpointUuid;
    // Two hellos racing would both register and the later one would win at random.
    if (this.registering.has(endpointUuid)) {
      connection.rejectAndClose('Endpoint is already connecting, connect again later');
      return;
    }

    // Said in time; a slow broker confirm must not count against the deadline.
    connection.helloReceived();
    this.registering.add(endpointUuid);
    const connectedAt = new Date();
    try {
      // Registers a new endpoint and marks it active; without it the endpoint must not be served.
      await this.bus.publish(
        ROUTING_KEY.EndpointConnected,
        {
          endpointUuid,
          connectionId: connection.id,
          connectedAt: connectedAt.toISOString(),
          connectedUntil: this.leaseEndingAfter(connectedAt),
          nextExpectedAt: frame.nextExpectedAt,
        },
        { messageId: `connected:${connection.id}` },
      );
    } catch (error) {
      this.logger.error(`Could not register the connection of ${endpointUuid}`, String(error));
      // A NonRetryableError (e.g. the event fails its schema) would fail again on every retry.
      connection.rejectAndClose(
        error instanceof NonRetryableError
          ? 'Not accepted: invalid hello'
          : 'Not accepted, connect again later',
      );
      return;
    } finally {
      this.registering.delete(endpointUuid);
    }

    // Set even if the socket closed meanwhile: reports it sent before closing still count.
    connection.endpointUuid = endpointUuid;
    if (connection.closed) {
      // Its close event already ran without an endpoint to announce, so announce it here.
      void this.announceDisconnect(connection, endpointUuid);
      return;
    }

    // The endpoint reconnected, perhaps while its old socket is half-open: the newest one wins.
    // Endpoints are not authenticated, so refusing it would not stop a takeover, only reconnects.
    this.connections.get(endpointUuid)?.destroy();
    this.connections.set(endpointUuid, connection);
    this.logger.log(`Endpoint ${endpointUuid} connected`);
    await connection.send({ type: 'welcome' });

    // Anything sent over a previous connection may have been lost with it, so resend everything.
    const dueCommands =
      (await this.readOpenCommandsOnHello(endpointUuid)) ??
      (await this.commands.findDueCommands(endpointUuid, 0));
    await this.sendInOrder(connection, dueCommands);
  }

  /**
   * The endpoint's open commands, read within its hello like a read of its own would be. Hellos
   * that arrive while the previous read runs share the next one, so a reconnect storm costs a few
   * queries, not one per endpoint. Undefined if that read failed.
   */
  private async readOpenCommandsOnHello(endpointUuid: string): Promise<Command[] | undefined> {
    if (!this.nextHelloRead) {
      const endpointUuids: string[] = [];
      const due = this.lastHelloRead.then(async () => {
        this.nextHelloRead = undefined;
        try {
          return await this.commands.findDueCommandsOf(endpointUuids, 0);
        } catch (error) {
          this.logger.error('Could not read the open commands of new connections', String(error));
          return undefined;
        }
      });
      this.nextHelloRead = { endpointUuids, due };
      this.lastHelloRead = due;
    }
    this.nextHelloRead.endpointUuids.push(endpointUuid);
    const due = await this.nextHelloRead.due;
    return due && (due.get(endpointUuid) ?? []);
  }

  /** Publishes a report, closes the command it answers, and acks it only once both are done. */
  private async acceptReport(
    connection: EndpointConnection,
    endpointUuid: string,
    frame: ReportFrame,
  ): Promise<void> {
    let ackRef: string;
    if (frame.type === 'scan_result') {
      ackRef = frame.scanId;
    } else {
      ackRef = frame.commandId;
    }

    try {
      // An answer must name a command of this endpoint, of its kind (and a terminate, its scan).
      const answers = frame.type === 'scan_result' ? 'scan' : 'terminate';
      if (frame.commandId) {
        const command = await this.commands.findCommand(frame.commandId, endpointUuid);
        if (
          command?.type !== answers ||
          (command.type === 'terminate' && command.scanId !== frame.scanId)
        ) {
          await connection.reject(
            answers === 'scan'
              ? `commandId ${frame.commandId} is not a scan command of this endpoint`
              : `commandId ${frame.commandId} is not a terminate of scan ${frame.scanId}`,
          );
          return;
        }
      }
      if (frame.type === 'scan_result') {
        await this.publishScanResult(endpointUuid, frame);
      } else {
        await this.publishTerminateResult(endpointUuid, frame);
      }
      if (frame.commandId) {
        await this.commands.completeCommand(frame.commandId, endpointUuid, answers);
      }
      await connection.send({ type: 'ack', ref: ackRef });
    } catch (error) {
      this.logger.error(`Could not accept ${frame.type} from ${endpointUuid}`, String(error));
      if (error instanceof NonRetryableError) {
        // Resending it would fail the same way, so no `ref`: the protocol's "invalid frame" reply.
        await connection.reject(`Not accepted: invalid ${frame.type}`);
        return;
      }
      await connection.send({
        type: 'error',
        ref: ackRef,
        message: 'Not accepted, send it again later',
      });
    }
  }

  private async publishScanResult(endpointUuid: string, frame: ScanResultFrame): Promise<void> {
    const scanReceived = toScanReceivedEvent({ ...frame, endpointUuid }, CommunicationType.Tcp);
    await this.bus.publish(ROUTING_KEY.ScanReceived, scanReceived, {
      messageId: scanReceivedMessageId(scanReceived.scanId),
      routingKey: scanReceivedRoutingKey(scanReceived),
    });
  }

  private async publishTerminateResult(
    endpointUuid: string,
    frame: TerminateResultFrame,
  ): Promise<void> {
    await this.bus.publish(
      ROUTING_KEY.EliminationReported,
      {
        commandId: frame.commandId,
        scanId: frame.scanId,
        endpointUuid,
        results: frame.results,
        receivedAt: new Date().toISOString(),
        nextExpectedAt: frame.nextExpectedAt,
      },
      { messageId: `eliminated:${frame.commandId}` },
    );
  }

  private onConnectionClosed(connection: EndpointConnection): void {
    this.openConnections.delete(connection);
    const endpointUuid = connection.endpointUuid;
    // Closed before `hello`: nothing was announced, so there is nothing to retract.
    if (!endpointUuid) {
      return;
    }
    // A reconnected endpoint already replaced this connection in the map; keep the new one.
    if (this.connections.get(endpointUuid) === connection) {
      this.connections.delete(endpointUuid);
      this.logger.log(`Endpoint ${endpointUuid} disconnected`);
    }
    void this.announceDisconnect(connection, endpointUuid);
  }

  private async announceDisconnect(
    connection: EndpointConnection,
    endpointUuid: string,
  ): Promise<void> {
    try {
      await this.bus.publish(
        ROUTING_KEY.EndpointDisconnected,
        { endpointUuid, connectionId: connection.id, disconnectedAt: new Date().toISOString() },
        { messageId: `disconnected:${connection.id}` },
      );
    } catch (error) {
      // The connection's lease runs out on its own.
      this.logger.warn(`Could not publish that ${endpointUuid} disconnected: ${String(error)}`);
    }
  }

  /** Resends due commands to every endpoint this instance holds. */
  private async sweepDueCommands(): Promise<void> {
    // A sweep slower than the interval is not joined by another one.
    if (this.sweeping || this.connections.size === 0) {
      return;
    }
    this.sweeping = true;
    try {
      // One query for all held endpoints; the few with something due then read and send their
      // commands in their connection's order, so a command answered meanwhile is not resent.
      const dueEndpoints = await this.commands.findEndpointsWithDueCommands(
        [...this.connections.keys()],
        this.config.resendAfterMs,
      );
      for (const endpointUuid of dueEndpoints) {
        this.deliverPending(endpointUuid);
      }
    } catch (error) {
      // The next sweep tries again.
      this.logger.error('Could not sweep for due commands', String(error));
    } finally {
      this.sweeping = false;
    }
  }

  private async deliverDueCommands(
    connection: EndpointConnection,
    endpointUuid: string,
    resendAfterMs: number,
  ): Promise<void> {
    await this.sendInOrder(
      connection,
      await this.commands.findDueCommands(endpointUuid, resendAfterMs),
    );
  }

  /** Stops at the first command the connection cannot take. */
  private async sendInOrder(connection: EndpointConnection, commands: Command[]): Promise<void> {
    for (const command of commands) {
      const wasSent = await connection.send(toCommandFrame(command));
      if (!wasSent) {
        return;
      }
      await this.commands.markCommandSent(command.id);
    }
  }

  private leaseEndingAfter(startedAt: Date): string {
    return new Date(startedAt.getTime() + this.config.presenceLeaseMs).toISOString();
  }
}
