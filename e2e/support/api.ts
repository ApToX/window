import { randomBytes, randomUUID } from 'node:crypto';
import { type APIRequestContext, expect } from '@playwright/test';
import type { Page, ScanCommandResult, ScanResult, Threat } from '@window/contracts';

/** In hash-analyzer's seed list, so a report containing it has one threat. */
export const EICAR_MD5 = '44d88612fea8a8f36de82e1278abb02f';

export function randomHash(): string {
  return randomBytes(32).toString('hex');
}

export function inMinutes(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

/** Reports a scan over REST the way an endpoint device does. */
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

/** Elimination status of each threat in the endpoint's last scan, by hash. */
export async function threatStatuses(
  request: APIRequestContext,
  endpointUuid: string,
): Promise<Record<string, string>> {
  const response = await request.get(`/api/endpoints/${endpointUuid}/threats`);
  expect(response.status()).toBe(200);
  const { items } = (await response.json()) as Page<Threat>;
  return Object.fromEntries(items.map((threat) => [threat.hash, threat.status]));
}

export async function removeMaliciousHash(request: APIRequestContext, hash: string): Promise<void> {
  await request.delete(`/api/malicious-hashes/${hash}`);
}
