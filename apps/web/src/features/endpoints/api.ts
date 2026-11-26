import type {
  ScanCommandResult,
  EndpointQuery,
  EndpointSummary,
  Page,
  PageQuery,
  Threat,
} from '@window/contracts';
import { request } from '../../shared/api/http';

/** Endpoint list backing the UI table, sorted and paginated server side. */
export function fetchEndpoints(
  query: EndpointQuery,
  signal?: AbortSignal,
): Promise<Page<EndpointSummary>> {
  return request('/endpoints', { params: { ...query }, signal });
}

/** One page of the malicious hashes from the endpoint's last scan, ordered by hash. */
export function fetchThreats(
  endpointUuid: string,
  query: PageQuery,
  signal?: AbortSignal,
): Promise<Page<Threat>> {
  return request(`/endpoints/${encodeURIComponent(endpointUuid)}/threats`, {
    params: { ...query },
    signal,
  });
}

/** Sends a `scan` command over TCP, now or when the endpoint next connects. */
export function requestScan(endpointUuid: string): Promise<ScanCommandResult> {
  return request(`/endpoints/${encodeURIComponent(endpointUuid)}/scan`, { method: 'POST' });
}
