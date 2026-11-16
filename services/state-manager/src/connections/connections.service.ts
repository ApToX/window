import { Inject, Injectable } from '@nestjs/common';
import {
  CommunicationType,
  type ConnectionsPresentEvent,
  type EndpointConnectedEvent,
  type EndpointDisconnectedEvent,
} from '@window/contracts';
import type { Database } from '@window/database';
import { DATABASE } from '../database/database.constants.js';

/**
 * Applies TCP connection events to endpoints; an endpoint is active while connected.
 *
 * A connection counts as open until its `connected_until` lease, which `connections.present`
 * extends. Events can arrive late or twice, so each is tied to its connection id:
 * - `endpoint.connected` applies only when newer than the connection already recorded
 *   (`connected_at` comes from different tcp-commander instances, whose clocks are assumed synced),
 * - `endpoint.disconnected` and `connections.present` apply only to that same connection,
 * - a disconnect clears the connection id, so a late lease extension cannot revive it.
 * When a disconnect is lost or overtaken, the lease still runs out.
 */
@Injectable()
export class ConnectionsService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  /** Registers the endpoint if it is new; `hello` counts as contact. */
  async recordConnection(event: EndpointConnectedEvent): Promise<void> {
    await this.db.query(
      `INSERT INTO state.endpoints AS e
         (uuid, last_seen_at, last_contact_at, next_expected_at, last_communication_type,
          connection_id, connected_at, connected_until)
       VALUES ($1, $2, $2, $3, $4, $5, $2, $6)
       ON CONFLICT (uuid) DO UPDATE SET
         last_seen_at = GREATEST(e.last_seen_at, EXCLUDED.last_seen_at),
         last_contact_at = GREATEST(e.last_contact_at, EXCLUDED.last_contact_at),
         last_communication_type = CASE WHEN e.last_contact_at <= EXCLUDED.last_contact_at
           THEN EXCLUDED.last_communication_type ELSE e.last_communication_type END,
         next_expected_at = CASE WHEN e.last_contact_at <= EXCLUDED.last_contact_at
           THEN COALESCE(EXCLUDED.next_expected_at, e.next_expected_at) ELSE e.next_expected_at END,
         connection_id = EXCLUDED.connection_id,
         connected_at = EXCLUDED.connected_at,
         connected_until = EXCLUDED.connected_until
       WHERE e.connected_at IS NULL OR e.connected_at < EXCLUDED.connected_at`,
      [
        event.endpointUuid,
        event.connectedAt,
        event.nextExpectedAt ?? null,
        CommunicationType.Tcp,
        event.connectionId,
        event.connectedUntil,
      ],
    );
  }

  /** The endpoint was in contact until the connection closed. */
  async recordDisconnection(event: EndpointDisconnectedEvent): Promise<void> {
    await this.db.query(
      `UPDATE state.endpoints
          SET connection_id = NULL,
              connected_until = NULL,
              last_seen_at = GREATEST(last_seen_at, $3)
        WHERE uuid = $1 AND connection_id = $2`,
      [event.endpointUuid, event.connectionId, event.disconnectedAt],
    );
  }

  /** Extends the lease of connections that are still open; a connected endpoint is "seen". */
  async extendConnectionLeases(event: ConnectionsPresentEvent): Promise<void> {
    if (event.connections.length === 0) {
      return;
    }

    const endpointUuids: string[] = [];
    const connectionIds: string[] = [];
    for (const connection of event.connections) {
      endpointUuids.push(connection.endpointUuid);
      connectionIds.push(connection.connectionId);
    }

    await this.db.query(
      `UPDATE state.endpoints AS e
          SET connected_until = GREATEST(e.connected_until, $2),
              last_seen_at = GREATEST(e.last_seen_at, $1)
         FROM unnest($3::uuid[], $4::uuid[]) AS c (uuid, connection_id)
        WHERE e.uuid = c.uuid AND e.connection_id = c.connection_id`,
      [event.at, event.connectedUntil, endpointUuids, connectionIds],
    );
  }
}
