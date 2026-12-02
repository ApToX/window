import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  type CommandsPendingEvent,
  ROUTING_KEY,
  type ScanCommandResult,
  type ScanRequestedEvent,
  type WindowFrame,
} from '@window/contracts';
import { type Database, enqueue, type Queryable } from '@window/database';
import { DATABASE } from '../database/database.constants.js';
import { SCHEMA } from '../database/migrations.js';

export type Command =
  | { id: string; endpointUuid: string; type: 'scan' }
  | { id: string; endpointUuid: string; type: 'terminate'; scanId: string; hashes: string[] };

interface CommandRow {
  id: string;
  endpoint_uuid: string;
  type: Command['type'];
  payload: { scanId?: unknown; hashes?: unknown } | null;
}

// Each retry means the open scan was answered meanwhile.
const OPEN_SCAN_ATTEMPTS = 3;

// Never sent, or sent at least $2 ms ago; one rule for the sweep and for the delivery it triggers.
const IS_DUE = `completed_at IS NULL
          AND (sent_at IS NULL OR sent_at <= now() - ($2::bigint * interval '1 millisecond'))`;

/**
 * Commands waiting for, or sent to, endpoint devices.
 *
 * A command is stored before its RabbitMQ message is acknowledged and completed only when the
 * endpoint answers, so a command for an offline endpoint waits here until it reconnects, and a
 * command lost with a dropped connection is sent again.
 */
@Injectable()
export class CommandsRepository {
  private readonly logger = new Logger(CommandsRepository.name);

  constructor(@Inject(DATABASE) private readonly db: Database) {}

  /**
   * Stores a command once; a redelivered message with the same id changes nothing. A new one is
   * announced as `commands.pending` through the outbox, in the same transaction.
   */
  async saveCommand(command: Command): Promise<void> {
    let payload: CommandRow['payload'] = {};
    if (command.type === 'terminate') {
      payload = { scanId: command.scanId, hashes: command.hashes };
    }

    await this.db.transaction(async (tx) => {
      const insertResult = await tx.query(
        `INSERT INTO commander.commands (id, endpoint_uuid, type, payload)
         VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [command.id, command.endpointUuid, command.type, JSON.stringify(payload)],
      );
      if (insertResult.rows.length > 0) {
        await enqueueCommandsPending(tx, command.endpointUuid);
      }
    });
  }

  /**
   * Queues a scan, unless one is already waiting for the endpoint; returns the open one.
   * A new one is announced as `scan.requested` and `commands.pending` through the outbox, in the
   * same transaction.
   */
  async openScanCommand(endpointUuid: string, attempt = 1): Promise<ScanCommandResult> {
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
      await enqueueCommandsPending(tx, endpointUuid);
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
      if (attempt >= OPEN_SCAN_ATTEMPTS) {
        // 503: the caller may try again; nothing is wrong with the request.
        throw new ServiceUnavailableException(
          `Could not queue a scan for ${endpointUuid}: open scans keep being answered`,
        );
      }
      // Answered between the two statements; queue a fresh one.
      return this.openScanCommand(endpointUuid, attempt + 1);
    }
    return { commandId: openScan.id, alreadyPending: true };
  }

  /**
   * The endpoint's open commands that are due: never sent, or sent longer ago than
   * `resendAfterMs` (all sent ones when 0, e.g. on reconnect). A corrupt one is closed unsent.
   */
  async findDueCommands(endpointUuid: string, resendAfterMs: number): Promise<Command[]> {
    const dueCommands = await this.findDueCommandsOf([endpointUuid], resendAfterMs);
    return dueCommands.get(endpointUuid) ?? [];
  }

  /** `findDueCommands` of several endpoints in one query, keyed by those that have any. */
  async findDueCommandsOf(
    endpointUuids: string[],
    resendAfterMs: number,
  ): Promise<Map<string, Command[]>> {
    const dueResult = await this.db.query<CommandRow>(
      `SELECT id::text AS id, endpoint_uuid::text AS endpoint_uuid, type, payload
         FROM commander.commands
        WHERE endpoint_uuid = ANY($1::uuid[])
          AND ${IS_DUE}
        ORDER BY created_at`,
      [endpointUuids, resendAfterMs],
    );
    const dueCommands = new Map<string, Command[]>();
    const corruptIds: string[] = [];
    for (const row of dueResult.rows) {
      const command = this.toCommand(row);
      if (!command) {
        corruptIds.push(row.id);
        continue;
      }
      const endpointCommands = dueCommands.get(row.endpoint_uuid);
      if (endpointCommands) {
        endpointCommands.push(command);
      } else {
        dueCommands.set(row.endpoint_uuid, [command]);
      }
    }
    if (corruptIds.length > 0) {
      // Otherwise every sweep would find, and log, them again; a failure here waits for the next.
      await this.db
        .query(
          `UPDATE commander.commands SET completed_at = now(), failed_reason = 'corrupt payload'
            WHERE id = ANY($1::uuid[]) AND completed_at IS NULL`,
          [corruptIds],
        )
        .catch((error: unknown) =>
          this.logger.error(
            `Could not close corrupt commands ${corruptIds.join(', ')}`,
            String(error),
          ),
        );
    }
    return dueCommands;
  }

  /** Those of `endpointUuids` with a command `findDueCommands` would return, in one query. */
  async findEndpointsWithDueCommands(
    endpointUuids: string[],
    resendAfterMs: number,
  ): Promise<string[]> {
    const dueResult = await this.db.query<{ endpoint_uuid: string }>(
      `SELECT DISTINCT endpoint_uuid::text AS endpoint_uuid
         FROM commander.commands
        WHERE endpoint_uuid = ANY($1::uuid[])
          AND ${IS_DUE}`,
      [endpointUuids, resendAfterMs],
    );
    return dueResult.rows.map((row) => row.endpoint_uuid);
  }

  async findCommand(commandId: string, endpointUuid: string): Promise<Command | undefined> {
    const commandResult = await this.db.query<CommandRow>(
      `SELECT id::text AS id, endpoint_uuid::text AS endpoint_uuid, type, payload
         FROM commander.commands
        WHERE id = $1 AND endpoint_uuid = $2`,
      [commandId, endpointUuid],
    );
    const row = commandResult.rows[0];
    return row && this.toCommand(row);
  }

  async markCommandSent(commandId: string): Promise<void> {
    await this.db.query(
      `UPDATE commander.commands SET sent_at = now(), send_count = send_count + 1 WHERE id = $1`,
      [commandId],
    );
  }

  async completeCommand(
    commandId: string,
    endpointUuid: string,
    type: Command['type'],
  ): Promise<void> {
    await this.db.query(
      `UPDATE commander.commands SET completed_at = now()
        WHERE id = $1 AND endpoint_uuid = $2 AND type = $3 AND completed_at IS NULL`,
      [commandId, endpointUuid, type],
    );
  }

  private toCommand(row: CommandRow): Command | undefined {
    if (row.type === 'scan') {
      return { id: row.id, endpointUuid: row.endpoint_uuid, type: 'scan' };
    }
    const { scanId, hashes } = row.payload ?? {};
    if (
      typeof scanId !== 'string' ||
      !Array.isArray(hashes) ||
      !hashes.every((hash): hash is string => typeof hash === 'string')
    ) {
      this.logger.error(`Command ${row.id} has a corrupt payload`);
      return undefined;
    }
    return {
      id: row.id,
      endpointUuid: row.endpoint_uuid,
      type: 'terminate',
      scanId,
      hashes,
    };
  }
}

/**
 * Tells every instance to send the endpoint's due commands now if it holds the connection, so a
 * command stored by another instance does not wait for the sweep. It goes through the outbox like
 * any event: published only once the command is committed, so the instance that reads it finds
 * the command. A lost hint costs only the sweep's delay.
 */
async function enqueueCommandsPending(tx: Queryable, endpointUuid: string): Promise<void> {
  const commandsPending: CommandsPendingEvent = { endpointUuid };
  await enqueue(tx, SCHEMA, ROUTING_KEY.CommandsPending, commandsPending);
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
