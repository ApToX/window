import type {
  CommandsPendingEvent,
  ConnectionsPresentEvent,
  EliminationReportedEvent,
  EndpointConnectedEvent,
  EndpointDisconnectedEvent,
  HashesUpdatedEvent,
  ScanAnalyzedEvent,
  ScanPersistedEvent,
  ScanReceivedEvent,
  ScanRequestedEvent,
  ThreatsDetectedEvent,
} from './events.js';

/** RabbitMQ exchanges. */
export const EXCHANGE = {
  /** Durable topic exchange carrying every domain event. */
  Events: 'window.events',
  /** Fanout-style topic exchange for hints every instance must see (cache invalidation). */
  Broadcast: 'window.broadcast',
  /** Alternate exchange of `Events`: catches anything no queue is bound for, so nothing vanishes. */
  Unroutable: 'window.unroutable',
} as const;

/** Routing keys of the domain events; each is also the message `type` property. */
export const ROUTING_KEY = {
  ScanReceived: 'scan.received',
  ScanRequested: 'scan.requested',
  ScanPersisted: 'scan.persisted',
  ScanAnalyzed: 'scan.analyzed',
  ThreatsDetected: 'threats.detected',
  EliminationReported: 'elimination.reported',
  EndpointConnected: 'endpoint.connected',
  EndpointDisconnected: 'endpoint.disconnected',
  ConnectionsPresent: 'connections.present',
  HashesUpdated: 'hashes.updated',
  CommandsPending: 'commands.pending',
} as const;

export type RoutingKey = (typeof ROUTING_KEY)[keyof typeof ROUTING_KEY];

/** Payload carried by each routing key. */
export interface EventMap {
  [ROUTING_KEY.ScanReceived]: ScanReceivedEvent;
  [ROUTING_KEY.ScanRequested]: ScanRequestedEvent;
  [ROUTING_KEY.ScanPersisted]: ScanPersistedEvent;
  [ROUTING_KEY.ScanAnalyzed]: ScanAnalyzedEvent;
  [ROUTING_KEY.ThreatsDetected]: ThreatsDetectedEvent;
  [ROUTING_KEY.EliminationReported]: EliminationReportedEvent;
  [ROUTING_KEY.EndpointConnected]: EndpointConnectedEvent;
  [ROUTING_KEY.EndpointDisconnected]: EndpointDisconnectedEvent;
  [ROUTING_KEY.ConnectionsPresent]: ConnectionsPresentEvent;
  [ROUTING_KEY.HashesUpdated]: HashesUpdatedEvent;
  [ROUTING_KEY.CommandsPending]: CommandsPendingEvent;
}

/** Durable work queues, one per consuming service. Instances of a service compete on its queue. */
export const QUEUE = {
  StateManager: 'window.state-manager',
  HashAnalyzer: 'window.hash-analyzer',
  TcpCommander: 'window.tcp-commander',
} as const;

export type Queue = (typeof QUEUE)[keyof typeof QUEUE];

/**
 * Which routing keys each queue is bound to.
 * Every service declares this whole topology on start, so a publisher that starts before a
 * consumer still lands its messages in a durable queue.
 */
export const SUBSCRIPTIONS: Record<Queue, readonly RoutingKey[]> = {
  [QUEUE.StateManager]: [
    ROUTING_KEY.ScanReceived,
    ROUTING_KEY.ScanRequested,
    ROUTING_KEY.ScanAnalyzed,
    ROUTING_KEY.EliminationReported,
    ROUTING_KEY.EndpointConnected,
    ROUTING_KEY.EndpointDisconnected,
    ROUTING_KEY.ConnectionsPresent,
  ],
  [QUEUE.HashAnalyzer]: [ROUTING_KEY.ScanPersisted],
  // scan.received closes the `scan` command a REST report answers.
  [QUEUE.TcpCommander]: [ROUTING_KEY.ThreatsDetected, ROUTING_KEY.ScanReceived],
};

/** Routing keys sent on the broadcast exchange instead of the work queues. */
export const BROADCAST_KEYS: readonly RoutingKey[] = [
  ROUTING_KEY.HashesUpdated,
  ROUTING_KEY.CommandsPending,
];
