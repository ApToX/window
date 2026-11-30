import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  CommunicationType,
  type EliminationReportedEvent,
  EliminationStatus,
  FINAL_ELIMINATION_STATUSES,
  type FinalEliminationStatus,
  normalizeHashes,
  ROUTING_KEY,
  type ScanAnalyzedEvent,
  type ScanPersistedEvent,
  type ScanReceivedEvent,
  type ScanRequestedEvent,
  type ThreatsDetectedEvent,
} from '@window/contracts';
import { type Database, enqueue, type Queryable } from '@window/database';
import { NonRetryableError } from '@window/messaging';
import { DATABASE } from '../database/database.constants.js';
import { SCHEMA } from '../database/migrations.js';

/**
 * Write side of state-manager, the only writer of endpoints, scans and threats.
 *
 * Every method is idempotent, because RabbitMQ and the outbox both deliver at least once, and
 * tolerates events arriving out of order, because several instances consume in parallel.
 * Events to publish are written to the outbox in the same transaction as the data.
 */
@Injectable()
export class ScansService {
  constructor(@Inject(DATABASE) private readonly db: Database) {}

  /** Records a scan and its endpoint's contact. Returns false when the scan was already recorded. */
  async recordScan(event: ScanReceivedEvent): Promise<boolean> {
    const hashes = normalizeHashes(event.hashes);
    // Nothing executed, so there is nothing to analyse: the scan is stored as already analysed.
    const isEmptyScan = hashes.length === 0;

    return this.db.transaction(async (tx) => {
      await this.upsertEndpointFromReport(tx, event);

      if (event.commandId) {
        await this.closeAnsweredScanCommand(tx, event.endpointUuid, event.commandId);
      }

      const isNewScan = await this.insertScan(tx, event, hashes, isEmptyScan);
      if (!isNewScan) {
        // Parking also drops this report's contact and command closure; accepted for a collision.
        await this.throwIfScanIsOwnedByAnotherEndpoint(tx, event);
        return false;
      }

      if (!isEmptyScan) {
        const scanPersisted: ScanPersistedEvent = {
          scanId: event.scanId,
          endpointUuid: event.endpointUuid,
          hashes,
        };
        await enqueue(tx, SCHEMA, ROUTING_KEY.ScanPersisted, scanPersisted);
      }
      return true;
    });
  }

  /**
   * Marks the endpoint as waiting for a requested scan. Ignored when a report already answered
   * that command, or a newer request is already recorded (events can arrive out of order).
   */
  async recordScanRequest(event: ScanRequestedEvent): Promise<void> {
    await this.db.transaction(async (tx) => {
      // Lock first: the UPDATE below then starts after any report holding the row has committed,
      // so its NOT EXISTS sees that report's scan. In one statement the subquery would keep the
      // snapshot from before the lock wait and could reopen an answered command.
      await tx.query('SELECT 1 FROM state.endpoints WHERE uuid = $1 FOR NO KEY UPDATE', [
        event.endpointUuid,
      ]);
      await tx.query(
        `UPDATE state.endpoints SET scan_command_id = $2, scan_requested_at = $3
        WHERE uuid = $1
          AND (scan_requested_at IS NULL OR scan_requested_at < $3)
          AND NOT EXISTS (SELECT 1 FROM state.scans WHERE command_id = $2 AND endpoint_uuid = $1)`,
        [event.endpointUuid, event.commandId, event.requestedAt],
      );
    });
  }

  /**
   * Stores the verdicts of a scan and, when threats were found, asks for their termination.
   * Returns false when the verdicts were already recorded.
   */
  async recordVerdicts(event: ScanAnalyzedEvent): Promise<boolean> {
    const maliciousHashes = normalizeHashes(event.maliciousHashes);

    if (maliciousHashes.length === 0) {
      // A clean verdict writes one row and no event, so the statement commits on its own.
      return (await this.markAnalyzed(this.db, event.scanId, 0)) !== undefined;
    }

    return this.db.transaction(async (tx) => {
      const endpointUuid = await this.markAnalyzed(tx, event.scanId, maliciousHashes.length);
      if (endpointUuid === undefined) {
        return false;
      }

      await tx.query(
        `INSERT INTO state.threats (scan_id, hash, endpoint_uuid, status, detected_at, updated_at)
         SELECT $1, hash, $2, $3, now(), now() FROM unnest($4::text[]) AS hash
         ON CONFLICT DO NOTHING`,
        [event.scanId, endpointUuid, EliminationStatus.Pending, maliciousHashes],
      );

      const threatsDetected: ThreatsDetectedEvent = {
        commandId: randomUUID(),
        scanId: event.scanId,
        endpointUuid,
        hashes: maliciousHashes,
      };
      await enqueue(tx, SCHEMA, ROUTING_KEY.ThreatsDetected, threatsDetected);
      return true;
    });
  }

  /**
   * Applies an endpoint's answer to a `terminate` command, which also counts as contact.
   * Replaying it changes nothing.
   */
  async recordElimination(event: EliminationReportedEvent): Promise<void> {
    // A `pending` result is not an answer yet, so it must not overwrite the stored status.
    // `eliminated` is final: answers can be processed in any order, and a `failed` answer to a
    // duplicate terminate (the file is already gone) must not undo it. failed -> eliminated is fine.
    const finalResults = event.results.filter((result) =>
      FINAL_ELIMINATION_STATUSES.includes(result.status as FinalEliminationStatus),
    );

    await this.db.transaction(async (tx) => {
      // Only an existing endpoint: the command was sent because it reported before.
      await tx.query(
        `UPDATE state.endpoints SET
           last_seen_at = GREATEST(last_seen_at, $2),
           last_contact_at = GREATEST(last_contact_at, $2),
           last_communication_type = CASE WHEN last_contact_at <= $2
             THEN $3 ELSE last_communication_type END,
           next_expected_at = CASE WHEN last_contact_at <= $2
             THEN COALESCE($4, next_expected_at) ELSE next_expected_at END
         WHERE uuid = $1`,
        [event.endpointUuid, event.receivedAt, CommunicationType.Tcp, event.nextExpectedAt ?? null],
      );

      if (finalResults.length === 0) {
        return;
      }

      await tx.query(
        `UPDATE state.threats AS t SET status = r.status, updated_at = now()
           FROM unnest($2::text[], $3::text[]) AS r (hash, status)
          WHERE t.scan_id = $1 AND t.endpoint_uuid = $4 AND t.hash = lower(r.hash)
            AND t.status <> r.status AND t.status <> 'eliminated'`,
        [
          event.scanId,
          finalResults.map((result) => result.hash),
          finalResults.map((result) => result.status),
          event.endpointUuid,
        ],
      );
    });
  }

  /**
   * Creates the endpoint on its first report, over REST or TCP. A report that arrives late moves
   * nothing backwards: contact fields follow the newest data-carrying message, and the last scan
   * the newest report, whatever presence checks came in between. Every comparison reads the
   * endpoint row (e), which ON CONFLICT re-reads at its latest version after waiting on a
   * concurrent report; a subquery here would use the older snapshot and could miss it.
   */
  private async upsertEndpointFromReport(tx: Queryable, event: ScanReceivedEvent): Promise<void> {
    await tx.query(
      `INSERT INTO state.endpoints AS e
         (uuid, last_seen_at, last_contact_at, next_expected_at, last_communication_type,
          last_scan_id, last_scan_received_at)
       VALUES ($1, $2, $2, $3, $4, $5, $2)
       ON CONFLICT (uuid) DO UPDATE SET
         last_seen_at = GREATEST(e.last_seen_at, EXCLUDED.last_seen_at),
         last_contact_at = GREATEST(e.last_contact_at, EXCLUDED.last_contact_at),
         next_expected_at = CASE WHEN e.last_contact_at <= EXCLUDED.last_contact_at
           THEN EXCLUDED.next_expected_at ELSE e.next_expected_at END,
         last_communication_type = CASE WHEN e.last_contact_at <= EXCLUDED.last_contact_at
           THEN EXCLUDED.last_communication_type ELSE e.last_communication_type END,
         last_scan_id = CASE WHEN e.last_scan_received_at > EXCLUDED.last_scan_received_at
           THEN e.last_scan_id ELSE EXCLUDED.last_scan_id END,
         last_scan_received_at = GREATEST(e.last_scan_received_at, EXCLUDED.last_scan_received_at)`,
      [
        event.endpointUuid,
        event.receivedAt,
        event.nextExpectedAt,
        event.communicationType,
        event.scanId,
      ],
    );
  }

  /** The report answers the endpoint's open scan command, so the UI stops showing it as waiting. */
  private async closeAnsweredScanCommand(
    tx: Queryable,
    endpointUuid: string,
    commandId: string,
  ): Promise<void> {
    await tx.query(
      `UPDATE state.endpoints SET scan_command_id = NULL, scan_requested_at = NULL
        WHERE uuid = $1 AND scan_command_id = $2`,
      [endpointUuid, commandId],
    );
  }

  /** Returns false when a scan with this id is already stored (a redelivered report). */
  private async insertScan(
    tx: Queryable,
    event: ScanReceivedEvent,
    hashes: string[],
    isEmptyScan: boolean,
  ): Promise<boolean> {
    const insertResult = await tx.query(
      `INSERT INTO state.scans (id, endpoint_uuid, communication_type, received_at,
                                next_expected_at, hashes, analyzed_at, malicious_count,
                                command_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      [
        event.scanId,
        event.endpointUuid,
        event.communicationType,
        event.receivedAt,
        event.nextExpectedAt,
        hashes,
        isEmptyScan ? event.receivedAt : null,
        isEmptyScan ? 0 : null,
        event.commandId ?? null,
      ],
    );
    return insertResult.rowCount !== 0;
  }

  /**
   * Scan ids come from the endpoint, so another endpoint may reuse one. Throwing rolls back the
   * endpoint upsert, which would otherwise point this endpoint's last scan at the other's.
   */
  private async throwIfScanIsOwnedByAnotherEndpoint(
    tx: Queryable,
    event: ScanReceivedEvent,
  ): Promise<void> {
    const scanResult = await tx.query(
      'SELECT 1 FROM state.scans WHERE id = $1 AND endpoint_uuid <> $2',
      [event.scanId, event.endpointUuid],
    );
    if (scanResult.rowCount !== 0) {
      throw new NonRetryableError(
        `Scan ${event.scanId} belongs to another endpoint than ${event.endpointUuid}`,
      );
    }
  }

  /** Returns the stored scan's endpoint, or undefined when its verdicts were already recorded. */
  private async markAnalyzed(
    db: Queryable,
    scanId: string,
    maliciousCount: number,
  ): Promise<string | undefined> {
    // The stored scan names its endpoint; the event's copy is not trusted for where threats go.
    const markAnalyzedResult = await db.query<{ endpoint_uuid: string }>(
      `UPDATE state.scans SET analyzed_at = now(), malicious_count = $2
        WHERE id = $1 AND analyzed_at IS NULL
        RETURNING endpoint_uuid::text`,
      [scanId, maliciousCount],
    );
    const endpointUuid = markAnalyzedResult.rows[0]?.endpoint_uuid;
    if (endpointUuid === undefined) {
      await this.throwIfScanIsUnknown(db, scanId);
    }
    return endpointUuid;
  }

  /** Verdicts for a scan that was never stored can never apply, so they are parked, not retried. */
  private async throwIfScanIsUnknown(db: Queryable, scanId: string): Promise<void> {
    const scanResult = await db.query('SELECT 1 FROM state.scans WHERE id = $1', [scanId]);
    if (scanResult.rowCount === 0) {
      throw new NonRetryableError(`Verdicts for unknown scan ${scanId}`);
    }
  }
}
