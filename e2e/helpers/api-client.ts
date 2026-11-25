import { randomUUID } from 'node:crypto';
import { type APIRequestContext, type APIResponse, expect } from '@playwright/test';
import type {
  EliminationStatus,
  Page,
  ScanCommandResult,
  ScanResult,
  Threat,
} from '@window/contracts';
import { inMinutes } from './time';

/** Sends a write again, after Retry-After, while the gateway's rate limit refuses it (429). */
export async function retryWhileRateLimited(
  send: () => Promise<APIResponse>,
): Promise<APIResponse> {
  for (;;) {
    const response = await send();
    if (response.status() !== 429) {
      return response;
    }
    const seconds = Number(response.headers()['retry-after']) || 1;
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  }
}

/** Reports a scan over REST the way an endpoint device does. Returns the scan id. */
export async function reportScan(
  request: APIRequestContext,
  report: Partial<ScanResult> & Pick<ScanResult, 'endpointUuid'>,
): Promise<string> {
  const scanId = report.scanId ?? randomUUID();
  const response = await retryWhileRateLimited(() =>
    request.post('/api/scan-results', {
      data: { hashes: [], nextExpectedAt: inMinutes(10), ...report, scanId },
    }),
  );
  expect(response.status(), await response.text()).toBe(202);
  return scanId;
}

export async function requestScan(
  request: APIRequestContext,
  endpointUuid: string,
): Promise<ScanCommandResult> {
  const response = await retryWhileRateLimited(() =>
    request.post(`/api/endpoints/${endpointUuid}/scan`),
  );
  expect(response.status()).toBe(202);
  return (await response.json()) as ScanCommandResult;
}

/** Elimination status of one threat in the endpoint's last scan; undefined if it is not there. */
export async function threatStatus(
  request: APIRequestContext,
  endpointUuid: string,
  hash: string,
): Promise<EliminationStatus | undefined> {
  const response = await request.get(`/api/endpoints/${endpointUuid}/threats`);
  expect(response.status()).toBe(200);
  const threats = (await response.json()) as Page<Threat>;
  const threat = threats.items.find((item) => item.hash === hash);
  return threat?.status;
}

export async function removeMaliciousHash(request: APIRequestContext, hash: string): Promise<void> {
  await retryWhileRateLimited(() => request.delete(`/api/malicious-hashes/${hash}`));
}
