import { Inject, Injectable } from '@nestjs/common';
import {
  CommunicationType,
  type EliminationStatus,
  EndpointState,
  type EndpointSortField,
  type EndpointSummary,
  type Page,
  type SortDirection,
  type Threat,
} from '@window/contracts';
import type { Database } from '@window/database';
import { stateManagerConfig, type StateManagerConfig } from '../config/state-manager.config.js';
import { DATABASE } from '../database/database.constants.js';

export interface PageQuery {
  page: number;
  pageSize: number;
}

export interface EndpointListQuery extends PageQuery {
  sortBy: EndpointSortField;
  sortDir: SortDirection;
}

/** Sort keys mapped to SQL; only these strings are ever interpolated into the query. */
const SORT_COLUMNS: Record<EndpointSortField, string> = {
  uuid: 'uuid',
  // Sorted by severity (active, unstable, inactive), not alphabetically.
  state: 'state_rank',
  lastSeenAt: 'last_seen_at',
  nextExpectedAt: 'next_expected_at',
  threatsCount: 'threats_count',
  lastCommunicationType: 'last_communication_type',
};

const STATE_BY_RANK = [EndpointState.Active, EndpointState.Unstable, EndpointState.Inactive];

interface EndpointRow {
  uuid: string;
  last_seen_at: Date;
  next_expected_at: Date | null;
  connected: boolean;
  last_communication_type: CommunicationType;
  threats_count: number | null;
  state_rank: number;
  scan_requested_at: Date | null;
}

interface ThreatRow {
  hash: string;
  status: EliminationStatus;
  detected_at: Date;
  updated_at: Date;
}

/**
 * Read side backing the UI.
 *
 * State is derived when queried rather than stored, so it is never stale and needs no scheduler:
 * - active    connected over TCP, or now ≤ next expected time
 * - unstable  otherwise (also when no next expected time was ever given), last contact less than
 *             `inactiveAfterMs` ago
 * - inactive  otherwise
 */
@Injectable()
export class EndpointsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(stateManagerConfig.KEY) private readonly config: StateManagerConfig,
  ) {}

  async list(query: EndpointListQuery, now = new Date()): Promise<Page<EndpointSummary>> {
    const column = SORT_COLUMNS[query.sortBy];
    const direction = query.sortDir === 'asc' ? 'ASC' : 'DESC';

    const [{ rows }, count] = await Promise.all([
      this.db.query<EndpointRow>(
        `SELECT * FROM (
           SELECT e.uuid::text AS uuid,
                  e.last_seen_at,
                  e.next_expected_at,
                  e.last_communication_type,
                  e.scan_requested_at,
                  COALESCE(e.connected_until > $1::timestamptz, false) AS connected,
                  -- NULL while the last scan awaits its verdicts, so "not checked" never looks clean.
                  CASE WHEN e.last_scan_id IS NULL THEN 0 ELSE s.malicious_count END AS threats_count,
                  CASE
                    WHEN e.connected_until > $1::timestamptz THEN 0
                    WHEN $1::timestamptz <= e.next_expected_at THEN 0
                    WHEN $1::timestamptz - e.last_seen_at < $2::bigint * interval '1 millisecond' THEN 1
                    ELSE 2
                  END AS state_rank
             FROM state.endpoints e
             LEFT JOIN state.scans s ON s.id = e.last_scan_id
         ) endpoints
         ORDER BY ${column} ${direction} NULLS LAST, uuid ASC
         LIMIT $3 OFFSET $4`,
        [
          now.toISOString(),
          this.config.inactiveAfterMs,
          query.pageSize,
          (query.page - 1) * query.pageSize,
        ],
      ),
      this.db.query<{ total: number }>('SELECT count(*)::int AS total FROM state.endpoints'),
    ]);

    return {
      items: rows.map((row) => ({
        uuid: row.uuid,
        state: STATE_BY_RANK[row.state_rank],
        lastSeenAt: new Date(row.last_seen_at).toISOString(),
        nextExpectedAt: row.next_expected_at && new Date(row.next_expected_at).toISOString(),
        connected: row.connected,
        threatsCount: row.threats_count,
        lastCommunicationType: row.last_communication_type,
        scanRequestedAt: row.scan_requested_at && new Date(row.scan_requested_at).toISOString(),
      })),
      total: count.rows[0]?.total ?? 0,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  /**
   * One page of the threats found by the endpoint's last scan, with their elimination status.
   * Returns undefined for an unknown endpoint.
   */
  async lastScanThreats(endpointUuid: string, query: PageQuery): Promise<Page<Threat> | undefined> {
    const [count, { rows }] = await Promise.all([
      // Grouped so an unknown endpoint gives no row rather than a count of 0.
      this.db.query<{ total: number }>(
        `SELECT count(t.hash)::int AS total
           FROM state.endpoints e
           LEFT JOIN state.threats t ON t.scan_id = e.last_scan_id
          WHERE e.uuid = $1
          GROUP BY e.uuid`,
        [endpointUuid],
      ),
      // A hash is unique within a scan (primary key (scan_id, hash)), so this order is total and
      // pages never overlap; the primary key index serves it.
      this.db.query<ThreatRow>(
        `SELECT t.hash, t.status, t.detected_at, t.updated_at
           FROM state.endpoints e
           JOIN state.threats t ON t.scan_id = e.last_scan_id
          WHERE e.uuid = $1
          ORDER BY t.hash
          LIMIT $2 OFFSET $3`,
        [endpointUuid, query.pageSize, (query.page - 1) * query.pageSize],
      ),
    ]);
    const [endpoint] = count.rows;
    if (!endpoint) {
      return undefined;
    }

    return {
      items: rows.map((row) => ({
        hash: row.hash,
        status: row.status,
        detectedAt: new Date(row.detected_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
      })),
      total: endpoint.total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }
}
