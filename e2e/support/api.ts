import { randomBytes, randomUUID } from 'node:crypto';
import { type APIRequestContext, expect } from '@playwright/test';
import type {
  EliminationStatus,
  Page,
  ScanCommandResult,
  ScanResult,
  Threat,
} from '@window/contracts';

/** In hash-analyzer's seed list, so a report containing it has one threat. */
export const EICAR_MD5 = '44d88612fea8a8f36de82e1278abb02f';

export function randomHash(): string {
  return randomBytes(32).toString('hex');
}

/** An ISO time `seconds` from now; negative for the past. */
export function inSeconds(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

/** An ISO time `minutes` from now; negative for the past. */
export function inMinutes(minutes: number): string {
  return inSeconds(minutes * 60);
}

/** Reports a scan over REST the way an endpoint device does. Returns the scan id. */
export async function reportScan(
  request: APIRequestContext,
  report: Partial<ScanResult> & Pick<ScanResult, 'endpointUuid'>,
): Promise<string> {
  const scanId = report.scanId ?? randomUUID();
  const response = await request.post('/api/scan-results', {
    data: { hashes: [], nextExpectedAt: inMinutes(10), ...report, scanId },
  });
  expect(response.status(), await response.text()).toBe(202);
  return scanId;
}

export async function requestScan(
  request: APIRequestContext,
  endpointUuid: string,
): Promise<ScanCommandResult> {
  const response = await request.post(`/api/endpoints/${endpointUuid}/scan`);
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
  await request.delete(`/api/malicious-hashes/${hash}`);
}
