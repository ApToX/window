import { check } from 'k6';
import http from 'k6/http';
import type {
  EndpointQuery,
  EndpointSummary,
  MaliciousHash,
  Page,
  PageQuery,
  ScanResult,
  Threat,
} from '@window/contracts';
import { API_URL } from '../config/targets.ts';

/**
 * Typed calls to api-gateway. Every request carries a `name` tag, so thresholds and the summary
 * group by route; the URL holds UUIDs and hashes, so grouping by it gives every request its own group.
 */

const JSON_HEADERS = { 'content-type': 'application/json' };

/** Fails fast with a hint when the stack is not running; call it from `setup()`. */
export function requireReadyStack(): void {
  const response = http.get(`${API_URL}/health/ready`, { tags: { name: 'GET /api/health/ready' } });
  if (response.status !== 200) {
    throw new Error(
      `Window is not ready at ${API_URL} (status ${response.status}). Start it with ` +
        '`docker compose up -d --build` and stop the simulator before a load test.',
    );
  }
}

/** Sends a scan report as an endpoint does. True when it was accepted (202). */
export function reportScan(report: ScanResult): boolean {
  const response = http.post(`${API_URL}/scan-results`, JSON.stringify(report), {
    headers: JSON_HEADERS,
    tags: { name: 'POST /api/scan-results' },
  });
  return check(response, { 'scan report accepted (202)': (r) => r.status === 202 });
}

export function listEndpoints(query: EndpointQuery): Page<EndpointSummary> | undefined {
  const response = http.get(`${API_URL}/endpoints?${toQueryString(query)}`, {
    tags: { name: 'GET /api/endpoints' },
  });
  const ok = check(response, { 'endpoint list loaded (200)': (r) => r.status === 200 });
  if (!ok) {
    return undefined;
  }
  return response.json() as unknown as Page<EndpointSummary>;
}

export function lastScanThreats(endpointUuid: string, query: PageQuery): Page<Threat> | undefined {
  const response = http.get(
    `${API_URL}/endpoints/${endpointUuid}/threats?${toQueryString(query)}`,
    {
      tags: { name: 'GET /api/endpoints/:uuid/threats' },
    },
  );
  const ok = check(response, { 'threats loaded (200)': (r) => r.status === 200 });
  if (!ok) {
    return undefined;
  }
  return response.json() as unknown as Page<Threat>;
}

/**
 * Threats in the endpoint's last scan, or undefined while state-manager does not know the endpoint
 * yet. Its own tag keeps these polls out of the dashboard's latency budget.
 */
export function pollThreatsTotal(endpointUuid: string): number | undefined {
  const response = http.get(`${API_URL}/endpoints/${endpointUuid}/threats?page=1&pageSize=1`, {
    tags: { name: 'GET /api/endpoints/:uuid/threats (poll)' },
    // 404 is expected until the report is stored, so it does not count as a failed request.
    responseCallback: http.expectedStatuses(200, 404),
  });
  if (response.status !== 200) {
    return undefined;
  }
  const threats = response.json() as unknown as Page<Threat>;
  return threats.total;
}

/** Asks an endpoint to scan. True once tcp-commander stored the command (202). */
export function requestScan(endpointUuid: string): boolean {
  const response = http.post(`${API_URL}/endpoints/${endpointUuid}/scan`, null, {
    tags: { name: 'POST /api/endpoints/:uuid/scan' },
  });
  return check(response, { 'scan requested (202)': (r) => r.status === 202 });
}

export function listMaliciousHashes(query: PageQuery): Page<MaliciousHash> | undefined {
  const response = http.get(`${API_URL}/malicious-hashes?${toQueryString(query)}`, {
    tags: { name: 'GET /api/malicious-hashes' },
  });
  const ok = check(response, { 'malicious list loaded (200)': (r) => r.status === 200 });
  if (!ok) {
    return undefined;
  }
  return response.json() as unknown as Page<MaliciousHash>;
}

/** True when the hash is on the list (201) afterwards. */
export function addMaliciousHash(hash: string, description: string): boolean {
  const response = http.post(`${API_URL}/malicious-hashes`, JSON.stringify({ hash, description }), {
    headers: JSON_HEADERS,
    tags: { name: 'POST /api/malicious-hashes' },
  });
  return check(response, {
    'hash added (201)': (r) =>
      r.status === 201 && (r.json() as unknown as MaliciousHash).hash === hash,
  });
}

export function removeMaliciousHash(hash: string): boolean {
  const response = http.del(`${API_URL}/malicious-hashes/${hash}`, null, {
    tags: { name: 'DELETE /api/malicious-hashes/:hash' },
  });
  return check(response, { 'hash removed (204)': (r) => r.status === 204 });
}

function toQueryString(query: object): string {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(query)) {
    parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`);
  }
  return parts.join('&');
}
