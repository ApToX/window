import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  CommunicationType,
  type EliminationReportedEvent,
  EliminationStatus,
  ROUTING_KEY,
  type ScanAnalyzedEvent,
  type ScanPersistedEvent,
  type ScanReceivedEvent,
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
    const hashes = [...new Set(event.hashes.map((hash) => hash.toLowerCase()))];

    return this.db.transaction(async (tx) => {
      // Creates the endpoint on its first report, over REST or TCP.
      // A report older than the newest one already applied must not move "last seen" backwards.
      await tx.query(
        `INSERT INTO state.endpoints AS e
           (uuid, last_seen_at, next_expected_at, last_communication_type, last_scan_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (uuid) DO UPDATE SET
           last_seen_at = EXCLUDED.last_seen_at,
           next_expected_at = EXCLUDED.next_expected_at,
           last_communication_type = EXCLUDED.last_communication_type,
           last_scan_id = EXCLUDED.last_scan_id
         WHERE e.last_seen_at <= EXCLUDED.last_seen_at`,
        [
          event.endpointUuid,
          event.receivedAt,
          event.nextExpectedAt,
          event.communicationType,
          event.scanId,
        ],
      );

      const clean = hashes.length === 0;
      const inserted = await tx.query(
        `INSERT INTO state.scans (id, endpoint_uuid, communication_type, received_at,
                                  next_expected_at, hashes, analyzed_at, malicious_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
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

  /** Stores the verdicts of a scan and, when threats were found, asks for their termination. */
  async recordVerdicts(event: ScanAnalyzedEvent): Promise<boolean> {
    const malicious = [...new Set(event.maliciousHashes.map((hash) => hash.toLowerCase()))];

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
    const final = new Set<string>([EliminationStatus.Eliminated, EliminationStatus.Failed]);
    const results = event.results.filter((result) => final.has(result.status));

    await this.db.transaction(async (tx) => {
      // Only an existing endpoint: the command was sent because it reported before.
      await tx.query(
        `UPDATE state.endpoints SET
           last_seen_at = $2,
           last_communication_type = $3,
           next_expected_at = COALESCE($4, next_expected_at)
         WHERE uuid = $1 AND last_seen_at <= $2`,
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
