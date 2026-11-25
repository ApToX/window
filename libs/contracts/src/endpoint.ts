/** Lifecycle state of an endpoint device, derived from its connection and contact timestamps. */
export enum EndpointState {
  /** Connected over TCP, or not yet past its next expected time. */
  Active = 'active',
  /** Not connected and past its next expected time (or never gave one). */
  Unstable = 'unstable',
  /** Unstable, and its last contact is older than the inactivity threshold. */
  Inactive = 'inactive',
}

/** Channel used for the most recent communication with an endpoint device. */
export enum CommunicationType {
  Rest = 'REST',
  Tcp = 'TCP',
}

/** Outcome of a `terminate` command for a single malicious hash. */
export enum EliminationStatus {
  Pending = 'pending',
  Eliminated = 'eliminated',
  Failed = 'failed',
}

/** Statuses an endpoint reports for a `terminate` command; a hash in one of them is settled. */
export const FINAL_ELIMINATION_STATUSES = [
  EliminationStatus.Eliminated,
  EliminationStatus.Failed,
] as const;

export type FinalEliminationStatus = (typeof FINAL_ELIMINATION_STATUSES)[number];

/** A detected malicious hash and whether it has been eliminated. */
export interface Threat {
  hash: string;
  status: EliminationStatus;
  detectedAt: string;
  /** When the elimination status last changed. */
  updatedAt: string;
}

/** Endpoint device as presented in the user interface list. */
export interface EndpointSummary {
  /** UUID generated on the endpoint device, not on Window. */
  uuid: string;
  state: EndpointState;
  /** Last contact: a report, a TCP `hello` or answer, or (while connected) the latest presence check. */
  lastSeenAt: string;
  /** Null until the endpoint reports when it will contact Window next. */
  nextExpectedAt: string | null;
  /** Whether the endpoint holds an open TCP connection. */
  connected: boolean;
  /** Malicious file count from the last report; null while that report is still being analysed. */
  threatsCount: number | null;
  lastCommunicationType: CommunicationType;
  /** When a `scan` command was requested that the endpoint has not answered yet; null when none. */
  scanRequestedAt: string | null;
}

/** Columns the endpoint list can be sorted by. */
export const ENDPOINT_SORT_FIELDS = [
  'uuid',
  'state',
  'lastSeenAt',
  'nextExpectedAt',
  'threatsCount',
  'lastCommunicationType',
] as const satisfies readonly (keyof EndpointSummary)[];

export type EndpointSortField = (typeof ENDPOINT_SORT_FIELDS)[number];

export type SortDirection = 'asc' | 'desc';

/** `page` (1-based) and `pageSize` of a paged list request. */
export interface PageQuery {
  page: number;
  pageSize: number;
}

/** Largest `pageSize` of the endpoint list and of an endpoint's threats (state-manager). */
export const MAX_ENDPOINT_PAGE_SIZE = 100;

/** Largest `pageSize` of the malicious hash list (hash-analyzer). */
export const MAX_MALICIOUS_HASH_PAGE_SIZE = 500;

/** A page of the endpoint list, sorted by one field. */
export interface EndpointQuery extends PageQuery {
  sortBy: EndpointSortField;
  sortDir: SortDirection;
}

/** One page of a sorted, paginated list. */
export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** Longest description of a known-malicious hash, checked by hash-analyzer and the UI. */
export const MAX_HASH_DESCRIPTION_LENGTH = 500;

/** An entry of the dynamic known-malicious hash list. */
export interface MaliciousHash {
  hash: string;
  description: string | null;
  createdAt: string;
}

/** Answer to a request for an on-demand scan. */
export interface ScanCommandResult {
  commandId: string;
  /** True when a scan was already waiting for the endpoint; no second one is queued. */
  alreadyPending: boolean;
}
