import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  CommunicationType,
  type EliminationStatus,
  EndpointState,
  type EndpointQuery,
  type EndpointSortField,
  type EndpointSummary,
  type Page,
  type PageQuery,
  type Threat,
} from '@window/contracts';
import type { Database } from '@window/database';
import { stateManagerConfig, type StateManagerConfig } from '../config/state-manager.config.js';
import { DATABASE } from '../database/database.constants.js';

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

// Postgres matches an index to an ORDER BY by its NULLS placement even on a NOT NULL column, so
// only the columns that can be NULL say NULLS LAST; the others read their ascending index (uuid,
// last_seen_at) backwards for a descending sort.
const NULLABLE_SORT_FIELDS: ReadonlySet<EndpointSortField> = new Set([
  'nextExpectedAt',
  'threatsCount',
]);

/** Indexed by the `state_rank` the endpoint list query computes (0, 1, 2). */
const ENDPOINT_STATE_BY_RANK = [
  EndpointState.Active,
  EndpointState.Unstable,
  EndpointState.Inactive,
];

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

/** Past the last page the one row has only `total`; its other columns are null. */
type PageRow<Row> = { total: number } & { [Column in keyof Row]: Row[Column] | null };

/**
 * Read side backing the UI.
 *
 * State is derived when queried rather than stored, so it is never stale and needs no scheduler:
 * - active    connected over TCP, or now ≤ next expected time
 * - unstable  otherwise (also when no next expected time was ever given), last seen
 *             (`last_seen_at`, presence included) less than `inactiveAfterMs` ago
 * - inactive  otherwise
 */
@Injectable()
export class EndpointsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    @Inject(stateManagerConfig.KEY) private readonly config: StateManagerConfig,
  ) {}

  async listEndpoints(query: EndpointQuery, now = new Date()): Promise<Page<EndpointSummary>> {
    const sortColumn = SORT_COLUMNS[query.sortBy];
    const sortDirection = query.sortDir === 'asc' ? 'ASC' : 'DESC';
    const offset = (query.page - 1) * query.pageSize;
    const nulls = NULLABLE_SORT_FIELDS.has(query.sortBy) ? ' NULLS LAST' : '';
    const order = `ORDER BY ${sortColumn} ${sortDirection}${nulls}, uuid ASC`;
    const page = `${order} LIMIT $3 OFFSET $4`;
    // Only threats_count needs the scans join to sort; every other sort pages the endpoints alone
    // (served by their indexes where they exist) and joins the last scan for the page rows only.
    // There `uuid` is the uuid column, so its primary key serves the uuid sort; outside it is the
    // text form, which sorts the same as it is fixed-width lowercase hex.
    const pageAfterJoin = query.sortBy === 'threatsCount';

    // One statement, so the page and its total come from the same snapshot. The page is a
    // materialized CTE: as the inner side of the join below it would have to be rescannable, and a
    // sort that spills to disk then writes its whole result out once more.
    const { rows } = await this.db.query<PageRow<EndpointRow>>(
      `WITH endpoint AS MATERIALIZED (
           SELECT e.uuid::text AS uuid,
                  e.last_seen_at,
                  e.next_expected_at,
                  e.last_communication_type,
                  e.scan_requested_at,
                  e.connected,
                  -- NULL while the last scan awaits its verdicts, so "not checked" never looks clean.
                  CASE WHEN e.last_scan_id IS NULL THEN 0 ELSE s.malicious_count END AS threats_count,
                  e.state_rank
             FROM (
               SELECT e.uuid,
                      e.last_seen_at,
                      e.next_expected_at,
                      e.last_communication_type,
                      e.scan_requested_at,
                      e.last_scan_id,
                      COALESCE(e.connected_until > $1::timestamptz, false) AS connected,
                      CASE
                        WHEN e.connected_until > $1::timestamptz THEN 0
                        WHEN $1::timestamptz <= e.next_expected_at THEN 0
                        WHEN $1::timestamptz - e.last_seen_at < $2::bigint * interval '1 millisecond' THEN 1
                        ELSE 2
                      END AS state_rank
                 FROM state.endpoints e
                 ${pageAfterJoin ? '' : page}
             ) e
             LEFT JOIN state.scans s ON s.id = e.last_scan_id
            ${pageAfterJoin ? page : ''}
         )
       SELECT counted.total, endpoint.*
         FROM (SELECT count(*)::int AS total FROM state.endpoints) counted
         LEFT JOIN endpoint ON true
        ${order}`,
      [now.toISOString(), this.config.inactiveAfterMs, query.pageSize, offset],
    );

    return {
      items: rows.flatMap((row) =>
        row.uuid === null ? [] : [this.toEndpointSummary(row as EndpointRow)],
      ),
      total: rows[0]?.total ?? 0,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  /** One page of the threats found by the endpoint's last scan, with their elimination status. */
  async listLastScanThreats(endpointUuid: string, query: PageQuery): Promise<Page<Threat>> {
    const offset = (query.page - 1) * query.pageSize;

    // One statement, so the page and its total come from the same snapshot. Grouped so an unknown
    // endpoint gives no row rather than a count of 0.
    const { rows } = await this.db.query<PageRow<ThreatRow>>(
      `SELECT counted.total, threat.*
         FROM (
           SELECT e.last_scan_id, count(t.hash)::int AS total
             FROM state.endpoints e
             LEFT JOIN state.threats t ON t.scan_id = e.last_scan_id
            WHERE e.uuid = $1
            GROUP BY e.uuid
         ) counted
         LEFT JOIN LATERAL (
           -- A hash is unique within a scan (primary key (scan_id, hash)), so this order is total
           -- and pages never overlap; the primary key index serves it.
           SELECT t.hash, t.status, t.detected_at, t.updated_at
             FROM state.threats t
            WHERE t.scan_id = counted.last_scan_id
            ORDER BY t.hash
            LIMIT $2 OFFSET $3
         ) threat ON true
        ORDER BY threat.hash`,
      [endpointUuid, query.pageSize, offset],
    );

    const endpointThreatCount = rows[0];
    if (!endpointThreatCount) {
      throw new NotFoundException(`Endpoint ${endpointUuid} is not known`);
    }

    return {
      items: rows.flatMap((row) => (row.hash === null ? [] : [this.toThreat(row as ThreatRow)])),
      total: endpointThreatCount.total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  private toEndpointSummary(row: EndpointRow): EndpointSummary {
    return {
      uuid: row.uuid,
      state: ENDPOINT_STATE_BY_RANK[row.state_rank],
      lastSeenAt: new Date(row.last_seen_at).toISOString(),
      nextExpectedAt: this.toIsoStringOrNull(row.next_expected_at),
      connected: row.connected,
      threatsCount: row.threats_count,
      lastCommunicationType: row.last_communication_type,
      scanRequestedAt: this.toIsoStringOrNull(row.scan_requested_at),
    };
  }

  private toThreat(row: ThreatRow): Threat {
    return {
      hash: row.hash,
      status: row.status,
      detectedAt: new Date(row.detected_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private toIsoStringOrNull(date: Date | null): string | null {
    if (date === null) {
      return null;
    }
    return new Date(date).toISOString();
  }
}
