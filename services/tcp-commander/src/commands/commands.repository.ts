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
  async saveCommand(command: Command): Promise<void> {
    let payload: CommandRow['payload'] = {};
    if (command.type === 'terminate') {
      payload = { scanId: command.scanId, hashes: command.hashes };
    }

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
  async openScanCommand(endpointUuid: string): Promise<ScanCommandResult> {
    const createdCommandId = await this.db.transaction(async (tx) => {
      const insertResult = await tx.query<{ id: string; created_at: Date }>(
        `INSERT INTO commander.commands (id, endpoint_uuid, type, payload)
         VALUES ($1, $2, 'scan', '{}')
         ON CONFLICT (endpoint_uuid) WHERE type = 'scan' AND completed_at IS NULL DO NOTHING
         RETURNING id::text AS id, created_at`,
        [randomUUID(), endpointUuid],
      );
      const createdCommand = insertResult.rows[0];
      if (!createdCommand) {
        return undefined;
      }

      const scanRequested: ScanRequestedEvent = {
        commandId: createdCommand.id,
        endpointUuid,
        requestedAt: new Date(createdCommand.created_at).toISOString(),
      };
      await enqueue(tx, SCHEMA, ROUTING_KEY.ScanRequested, scanRequested, createdCommand.id);
      return createdCommand.id;
    });
    if (createdCommandId) {
      return { commandId: createdCommandId, alreadyPending: false };
    }

    const openScanResult = await this.db.query<{ id: string }>(
      `SELECT id::text AS id FROM commander.commands
        WHERE endpoint_uuid = $1 AND type = 'scan' AND completed_at IS NULL`,
      [endpointUuid],
    );
    const openScan = openScanResult.rows[0];
    if (!openScan) {
      // Answered between the two statements; queue a fresh one.
      return this.openScanCommand(endpointUuid);
    }
    return { commandId: openScan.id, alreadyPending: true };
  }

  /**
   * The endpoint's open commands that are due: never sent, or sent longer ago than
   * `resendAfterMs` (all sent ones when 0, e.g. on reconnect).
   */
  async findDueCommands(endpointUuid: string, resendAfterMs: number): Promise<Command[]> {
    const dueResult = await this.db.query<CommandRow>(
      `SELECT id::text AS id, endpoint_uuid::text AS endpoint_uuid, type, payload
         FROM commander.commands
        WHERE endpoint_uuid = $1
          AND completed_at IS NULL
          AND (sent_at IS NULL OR sent_at <= now() - ($2::bigint * interval '1 millisecond'))
        ORDER BY created_at`,
      [endpointUuid, resendAfterMs],
    );
    return dueResult.rows.map((row) => this.toCommand(row));
  }

  async markCommandSent(commandId: string): Promise<void> {
    await this.db.query(
      `UPDATE commander.commands SET sent_at = now(), send_count = send_count + 1 WHERE id = $1`,
      [commandId],
    );
  }

  /** Closes a command once its endpoint answered; only that endpoint can close it. */
  async completeCommand(commandId: string, endpointUuid: string): Promise<void> {
    await this.db.query(
      `UPDATE commander.commands SET completed_at = now()
        WHERE id = $1 AND endpoint_uuid = $2 AND completed_at IS NULL`,
      [commandId, endpointUuid],
    );
  }

  private toCommand(row: CommandRow): Command {
    if (row.type === 'scan') {
      return { id: row.id, endpointUuid: row.endpoint_uuid, type: 'scan' };
    }
    return {
      id: row.id,
      endpointUuid: row.endpoint_uuid,
      type: 'terminate',
      scanId: row.payload.scanId ?? '',
      hashes: row.payload.hashes ?? [],
    };
  }
}

/** The frame that carries a command to its endpoint. */
export function toCommandFrame(command: Command): WindowFrame {
  if (command.type === 'scan') {
    return { type: 'scan', commandId: command.id };
  }
  return {
    type: 'terminate',
    commandId: command.id,
    scanId: command.scanId,
    hashes: command.hashes,
  };
}
