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
import { type Database, enqueue } from '@window/database';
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

    return this.db.transaction(async (tx) => {
      // Creates the endpoint on its first report, over REST or TCP. A report that arrives late
      // moves nothing backwards: contact fields follow the newest data-carrying message, and the
      // last scan the newest report, whatever presence checks came in between. Every comparison
      // reads the endpoint row (e), which ON CONFLICT re-reads at its latest version after waiting
      // on a concurrent report; a subquery here would use the older snapshot and could miss it.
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

      if (event.commandId) {
        // The report answers the endpoint's open scan command.
        await tx.query(
          `UPDATE state.endpoints SET scan_command_id = NULL, scan_requested_at = NULL
            WHERE uuid = $1 AND scan_command_id = $2`,
          [event.endpointUuid, event.commandId],
        );
      }

      const clean = hashes.length === 0;
      const inserted = await tx.query(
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
          // Nothing executed, so there is nothing to analyse.
          clean ? event.receivedAt : null,
          clean ? 0 : null,
          event.commandId ?? null,
        ],
      );
      if (inserted.rowCount === 0) {
        return false;
      }

      if (!clean) {
        const persisted: ScanPersistedEvent = {
          scanId: event.scanId,
          endpointUuid: event.endpointUuid,
          hashes,
        };
        await enqueue(tx, SCHEMA, ROUTING_KEY.ScanPersisted, persisted);
      }
      return true;
    });
  }

  /**
   * Marks the endpoint as waiting for a requested scan. Ignored when a report already answered
   * that command, or a newer request is already recorded (events can arrive out of order).
   */
  async recordScanRequest(event: ScanRequestedEvent): Promise<void> {
    await this.db.query(
      `UPDATE state.endpoints SET scan_command_id = $2, scan_requested_at = $3
        WHERE uuid = $1
          AND (scan_requested_at IS NULL OR scan_requested_at < $3)
          AND NOT EXISTS (SELECT 1 FROM state.scans WHERE command_id = $2)`,
      [event.endpointUuid, event.commandId, event.requestedAt],
    );
  }

  /** Stores the verdicts of a scan and, when threats were found, asks for their termination. */
  async recordVerdicts(event: ScanAnalyzedEvent): Promise<boolean> {
    const malicious = normalizeHashes(event.maliciousHashes);

    return this.db.transaction(async (tx) => {
      const updated = await tx.query(
        `UPDATE state.scans SET analyzed_at = now(), malicious_count = $2
          WHERE id = $1 AND analyzed_at IS NULL`,
        [event.scanId, malicious.length],
      );
      if (updated.rowCount === 0) {
        const exists = await tx.query('SELECT 1 FROM state.scans WHERE id = $1', [event.scanId]);
        if (exists.rowCount === 0) {
          throw new NonRetryableError(`Verdicts for unknown scan ${event.scanId}`);
        }
        return false;
      }

      if (malicious.length === 0) {
        return true;
      }

      await tx.query(
        `INSERT INTO state.threats (scan_id, hash, endpoint_uuid, status, detected_at, updated_at)
         SELECT $1, hash, $2, $3, now(), now() FROM unnest($4::text[]) AS hash
         ON CONFLICT DO NOTHING`,
        [event.scanId, event.endpointUuid, EliminationStatus.Pending, malicious],
      );

      const detected: ThreatsDetectedEvent = {
        commandId: randomUUID(),
        scanId: event.scanId,
        endpointUuid: event.endpointUuid,
        hashes: malicious,
      };
      await enqueue(tx, SCHEMA, ROUTING_KEY.ThreatsDetected, detected);
      return true;
    });
  }

  /**
   * Applies an endpoint's answer to a `terminate` command, which also counts as contact.
   * Replaying it changes nothing.
   */
  async recordElimination(event: EliminationReportedEvent): Promise<void> {
    const results = event.results.filter((result) =>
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

      if (results.length > 0) {
        await tx.query(
          `UPDATE state.threats AS t SET status = r.status, updated_at = now()
             FROM unnest($2::text[], $3::text[]) AS r (hash, status)
            WHERE t.scan_id = $1 AND t.hash = lower(r.hash) AND t.status <> r.status`,
          [
            event.scanId,
            results.map((result) => result.hash),
            results.map((result) => result.status),
          ],
        );
      }
    });
  }
}
