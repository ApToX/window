import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  CommunicationType,
  type EndpointFrame,
  ROUTING_KEY,
  scanReceivedMessageId,
  toScanReceivedEvent,
} from '@window/contracts';
import { MessageBus } from '@window/messaging';
import { CommandsRepository, toFrame } from '../commands/commands.repository.js';
import { tcpCommanderConfig, type TcpCommanderConfig } from '../config/tcp-commander.config.js';
import { EndpointConnection } from './endpoint-connection.js';
import { FrameDecoder, parseEndpointFrame } from './endpoint-protocol.js';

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
  private readonly connections = new Map<string, EndpointConnection>();
  private server?: Server;
  private sweep?: NodeJS.Timeout;
  private presence?: NodeJS.Timeout;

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

  /** Starts accepting endpoints; resolves with the bound port (useful with port 0 in tests). */
  async listen(port = this.config.tcpPort): Promise<number> {
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(port, resolve));

    this.sweep = setInterval(() => void this.sweepDueCommands(), this.config.sweepIntervalMs);
    this.presence = setInterval(() => void this.announcePresence(), this.config.presenceIntervalMs);
    return (server.address() as AddressInfo).port;
  }

  isConnected(endpointUuid: string): boolean {
    return this.connections.has(endpointUuid);
  }

  /** Sends the endpoint's due commands now if this instance holds its connection. */
  async deliverPending(endpointUuid: string): Promise<void> {
    await this.deliverDue([endpointUuid], this.config.resendAfterMs);
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.sweep);
    clearInterval(this.presence);
    for (const connection of this.connections.values()) {
      connection.destroy();
    }
    await new Promise<void>((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
  }

  private accept(socket: Socket): void {
    const connection = new EndpointConnection(socket, this.logger);
    const decoder = new FrameDecoder(this.config.maxFrameBytes);

    socket.on('data', (chunk) => {
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch (error) {
        connection.reject((error as Error).message, true);
        return;
      }
      for (const line of lines) {
        connection.serial(() => this.handle(connection, line));
      }
    });
    socket.on('error', (error) => this.logger.warn(`Socket error: ${error.message}`));
    socket.on('close', () => {
      const uuid = connection.endpointUuid;
      if (uuid && this.connections.get(uuid) === connection) {
        this.connections.delete(uuid);
        this.logger.log(`Endpoint ${uuid} disconnected`);
      }
      if (uuid) {
        void this.announceDisconnect(connection, uuid);
      }
    });
  }

  private async handle(connection: EndpointConnection, line: string): Promise<void> {
    let frame: EndpointFrame;
    try {
      frame = parseEndpointFrame(line);
    } catch (error) {
      connection.reject((error as Error).message);
      return;
    }

    if (frame.type === 'hello') {
      await this.onHello(connection, frame);
      return;
    }
    if (!connection.endpointUuid) {
      connection.reject('Send hello first', true);
      return;
    }
    await this.acceptReport(connection, connection.endpointUuid, frame);
  }

  private async onHello(connection: EndpointConnection, frame: HelloFrame): Promise<void> {
    if (connection.endpointUuid) {
      connection.reject('Already said hello');
      return;
    }

    const { endpointUuid, nextExpectedAt } = frame;
    const connectedAt = new Date();
    try {
      // Registers a new endpoint and marks it active; without it the endpoint must not be served.
      await this.bus.publish(
        ROUTING_KEY.EndpointConnected,
        {
          endpointUuid,
          connectionId: connection.id,
          connectedAt: connectedAt.toISOString(),
          connectedUntil: this.leaseFrom(connectedAt),
          nextExpectedAt,
        },
        { messageId: `connected:${connection.id}` },
      );
    } catch (error) {
      this.logger.error(`Could not register the connection of ${endpointUuid}`, String(error));
      connection.reject('Not accepted, connect again later', true);
      return;
    }

    // Set even if the socket closed meanwhile: reports it sent before closing still count.
    connection.endpointUuid = endpointUuid;
    if (connection.closed) {
      // Its close event already ran without an endpoint to announce, so announce it here.
      void this.announceDisconnect(connection, endpointUuid);
      return;
    }

    const previous = this.connections.get(endpointUuid);
    if (previous && previous !== connection) {
      // The endpoint reconnected before its old connection timed out.
      previous.destroy();
    }
    this.connections.set(endpointUuid, connection);
    this.logger.log(`Endpoint ${endpointUuid} connected`);
    await connection.send({ type: 'welcome' });

    // Anything sent over a previous connection may have been lost with it.
    await this.deliverTo(connection, endpointUuid, 0);
  }

  /** Publishes a report, closes the command it answers, and acks it only once both are done. */
  private async acceptReport(
    connection: EndpointConnection,
    endpointUuid: string,
    frame: ReportFrame,
  ): Promise<void> {
    const ref = frame.type === 'scan_result' ? frame.scanId : frame.commandId;
    try {
      if (frame.type === 'scan_result') {
        await this.publishScanResult(endpointUuid, frame);
      } else {
        await this.publishTerminateResult(endpointUuid, frame);
      }
      if (frame.commandId) {
        await this.commands.complete(frame.commandId, endpointUuid);
      }
      await connection.send({ type: 'ack', ref });
    } catch (error) {
      this.logger.error(`Could not accept ${frame.type} from ${endpointUuid}`, String(error));
      await connection.send({ type: 'error', ref, message: 'Not accepted, send it again later' });
    }
  }

  private async publishScanResult(endpointUuid: string, frame: ScanResultFrame): Promise<void> {
    const event = toScanReceivedEvent({ ...frame, endpointUuid }, CommunicationType.Tcp);
    await this.bus.publish(ROUTING_KEY.ScanReceived, event, {
      messageId: scanReceivedMessageId(event.scanId),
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
    await this.deliverDue([...this.connections.keys()], this.config.resendAfterMs);
  }

  /** Extends the lease of every connection this instance holds. */
  async announcePresence(): Promise<void> {
    if (this.connections.size === 0) {
      return;
    }
    const at = new Date();
    try {
      await this.bus.publish(ROUTING_KEY.ConnectionsPresent, {
        at: at.toISOString(),
        connectedUntil: this.leaseFrom(at),
        connections: [...this.connections].map(([endpointUuid, { id }]) => ({
          endpointUuid,
          connectionId: id,
        })),
      });
    } catch (error) {
      this.logger.warn(`Could not announce connections: ${String(error)}`);
    }
  }

  private leaseFrom(time: Date): string {
    return new Date(time.getTime() + this.config.presenceLeaseMs).toISOString();
  }

  /** Queues a delivery on each held connection; it runs after the connection's earlier tasks. */
  private async deliverDue(endpointUuids: string[], resendAfterMs: number): Promise<void> {
    for (const uuid of endpointUuids) {
      const connection = this.connections.get(uuid);
      if (connection) {
        connection.serial(() => this.deliverTo(connection, uuid, resendAfterMs));
      }
    }
  }

  private async deliverTo(
    connection: EndpointConnection,
    endpointUuid: string,
    resendAfterMs: number,
  ): Promise<void> {
    const due = await this.commands.due([endpointUuid], resendAfterMs);
    for (const command of due) {
      if (!(await connection.send(toFrame(command)))) {
        return;
      }
      await this.commands.markSent(command.id);
    }
  }
}
