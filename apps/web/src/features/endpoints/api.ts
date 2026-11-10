import type {
  ScanCommandResult,
  EndpointSortField,
  EndpointSummary,
  Page,
  SortDirection,
  Threat,
} from '@window/contracts';
import { request } from '../../shared/api/http';

export interface EndpointQuery {
  /** 1-based, as the API expects. */
  page: number;
  pageSize: number;
  sortBy: EndpointSortField;
  sortDir: SortDirection;
}

/** Endpoint list backing the UI table, sorted and paginated server side. */
export function fetchEndpoints(query: EndpointQuery): Promise<Page<EndpointSummary>> {
  return request('/endpoints', { params: { ...query } });
}

/** Malicious hashes from the endpoint's last scan and their elimination status. */
export function fetchThreats(endpointUuid: string): Promise<Threat[]> {
  return request(`/endpoints/${endpointUuid}/threats`);
}

/** Sends a `scan` command over TCP, now or when the endpoint next connects. */
export function requestScan(endpointUuid: string): Promise<ScanCommandResult> {
  return request(`/endpoints/${endpointUuid}/scan`, { method: 'POST' });
}
