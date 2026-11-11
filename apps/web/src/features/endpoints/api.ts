import type {
  ScanCommandResult,
  EndpointSortField,
  EndpointSummary,
  Page,
  SortDirection,
  Threat,
} from '@window/contracts';
import { request } from '../../shared/api/http';

export interface PageQuery {
  /** 1-based, as the API expects. */
  page: number;
  pageSize: number;
}

export interface EndpointQuery extends PageQuery {
  sortBy: EndpointSortField;
  sortDir: SortDirection;
}

/** Endpoint list backing the UI table, sorted and paginated server side. */
export function fetchEndpoints(query: EndpointQuery): Promise<Page<EndpointSummary>> {
  return request('/endpoints', { params: { ...query } });
}

/** One page of the malicious hashes from the endpoint's last scan, ordered by hash. */
export function fetchThreats(endpointUuid: string, query: PageQuery): Promise<Page<Threat>> {
  return request(`/endpoints/${endpointUuid}/threats`, { params: { ...query } });
}

/** Sends a `scan` command over TCP, now or when the endpoint next connects. */
export function requestScan(endpointUuid: string): Promise<ScanCommandResult> {
  return request(`/endpoints/${endpointUuid}/scan`, { method: 'POST' });
}
