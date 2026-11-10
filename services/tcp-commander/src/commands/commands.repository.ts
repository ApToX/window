import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  ROUTING_KEY,
  type ScanCommandResult,
  type ScanRequestedEvent,
  type WindowFrame,
} from '@window/contracts';
import { type Database, enqueue } from '@window/database';
import { DATABASE } from '../database/database.constants.js';
import { SCHEMA } from '../database/migrations.js';

export type Command =
  | { id: string; endpointUuid: string; type: 'scan' }
  | { id: string; endpointUuid: string; type: 'terminate'; scanId: string; hashes: string[] };

interface CommandRow {
  id: string;
  endpoint_uuid: string;
  type: Command['type'];
  payload: { scanId?: string; hashes?: string[] };
}

/** The frame that carries a command to its endpoint. */
export function toFrame(command: Command): WindowFrame {
  return command.type === 'scan'
    ? { type: 'scan', commandId: command.id }
    : { type: 'terminate', commandId: command.id, scanId: command.scanId, hashes: command.hashes };
}

/**
 * Commands waiting for, or sent to, endpoint devices.
 *
 * A command is stored before its RabbitMQ message is acknowledged and completed only when the
 * endpoint answers, so a command for an offline endpoint waits here until it reconnects, and a
 * command lost with a dropped connection is sent again.
 */
@Injectable()
export class CommandsRepository {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  /** Stores a command once; a redelivered message with the same id changes nothing. */
  async save(command: Command): Promise<void> {
    const payload =
      command.type === 'terminate' ? { scanId: command.scanId, hashes: command.hashes } : {};
    await this.db.query(
      `INSERT INTO commander.commands (id, endpoint_uuid, type, payload)
       VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
      [command.id, command.endpointUuid, command.type, JSON.stringify(payload)],
    );
  }

  /**
   * Queues a scan, unless one is already waiting for the endpoint; returns the open one.
   * A new one is announced as `scan.requested` through the outbox, in the same transaction.
   */
  async requestScan(endpointUuid: string): Promise<ScanCommandResult> {
    const created = await this.db.transaction(async (tx) => {
      const inserted = await tx.query<{ id: string; created_at: Date }>(
        `INSERT INTO commander.commands (id, endpoint_uuid, type, payload)
         VALUES ($1, $2, 'scan', '{}')
         ON CONFLICT (endpoint_uuid) WHERE type = 'scan' AND completed_at IS NULL DO NOTHING
         RETURNING id::text AS id, created_at`,
        [randomUUID(), endpointUuid],
      );
      const row = inserted.rows[0];
      if (row) {
        const requested: ScanRequestedEvent = {
          commandId: row.id,
          endpointUuid,
          requestedAt: new Date(row.created_at).toISOString(),
        };
        await enqueue(tx, SCHEMA, ROUTING_KEY.ScanRequested, requested, row.id);
      }
      return row;
    });
    if (created) {
      return { commandId: created.id, alreadyPending: false };
    }

    const open = await this.db.query<{ id: string }>(
      `SELECT id::text AS id FROM commander.commands
        WHERE endpoint_uuid = $1 AND type = 'scan' AND completed_at IS NULL`,
      [endpointUuid],
    );
    if (open.rows.length === 0) {
      // Answered between the two statements; queue a fresh one.
      return this.requestScan(endpointUuid);
    }
    return { commandId: open.rows[0].id, alreadyPending: true };
  }

  /**
   * Open commands of the given endpoints that are due: never sent, or sent longer ago than
   * `resendAfterMs` (all sent ones when 0, e.g. on reconnect).
   */
  async due(endpointUuids: string[], resendAfterMs: number): Promise<Command[]> {
    if (endpointUuids.length === 0) {
      return [];
    }
    const { rows } = await this.db.query<CommandRow>(
      `SELECT id::text AS id, endpoint_uuid::text AS endpoint_uuid, type, payload
         FROM commander.commands
        WHERE endpoint_uuid = ANY($1::uuid[])
          AND completed_at IS NULL
          AND (sent_at IS NULL OR sent_at <= now() - ($2::bigint * interval '1 millisecond'))
        ORDER BY created_at`,
      [endpointUuids, resendAfterMs],
    );

    return rows.map((row) =>
      row.type === 'scan'
        ? { id: row.id, endpointUuid: row.endpoint_uuid, type: 'scan' }
        : {
            id: row.id,
            endpointUuid: row.endpoint_uuid,
            type: 'terminate',
            scanId: row.payload.scanId ?? '',
            hashes: row.payload.hashes ?? [],
          },
    );
  }

  async markSent(id: string): Promise<void> {
    await this.db.query(
      `UPDATE commander.commands SET sent_at = now(), send_count = send_count + 1 WHERE id = $1`,
      [id],
    );
  }

  /** Closes a command once its endpoint answered; only that endpoint can close it. */
  async complete(id: string, endpointUuid: string): Promise<void> {
    await this.db.query(
      `UPDATE commander.commands SET completed_at = now()
        WHERE id = $1 AND endpoint_uuid = $2 AND completed_at IS NULL`,
      [id, endpointUuid],
    );
  }
}
