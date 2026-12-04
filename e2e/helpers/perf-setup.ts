import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { HASH_DESCRIPTIONS } from '../object-repository/test-data/hashes';
import { removeMaliciousHash, reportScan, retryWhileRateLimited } from './api-client';
import { randomHash } from './random';

/** Hashes added per round of API calls while seeding: fast, without flooding the API. */
const SEED_BATCH_SIZE = 25;

/**
 * Worst case for polling: every refresh changes every row, so the UI can skip nothing. Done in
 * the network layer, so the app runs unmodified.
 */
export async function changeEveryRowOnRefresh(page: Page): Promise<void> {
  await page.route(/\/api\/endpoints\?/, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { items: { lastSeenAt: string }[] };
    for (const item of body.items) {
      item.lastSeenAt = new Date(Date.now() - Math.random() * 600_000).toISOString();
    }
    await route.fulfill({ response, json: body });
  });
}

/**
 * Typical polling: each list keeps its first response, and every refresh after it changes the
 * last-seen time of `rowsPerRefresh` rows (none for 0), so the UI can skip the unchanged ones.
 */
export async function changeSomeRowsOnRefresh(page: Page, rowsPerRefresh: number): Promise<void> {
  const firstBodies = new Map<string, { items: { lastSeenAt: string }[] }>();
  let changed = 0;
  await page.route(/\/api\/endpoints\?/, async (route) => {
    const response = await route.fetch();
    const url = route.request().url();
    let body = firstBodies.get(url);
    if (!body) {
      body = (await response.json()) as { items: { lastSeenAt: string }[] };
      firstBodies.set(url, body);
    } else {
      for (let row = 0; row < rowsPerRefresh && body.items.length > 0; row++) {
        body.items[changed++ % body.items.length].lastSeenAt = new Date().toISOString();
      }
    }
    await route.fulfill({ response, json: body });
  });
}

/** Adds `count` malicious hashes and an endpoint whose last scan found all of them. */
export async function seedEndpointWithThreats(
  request: APIRequestContext,
  count: number,
): Promise<{ endpointUuid: string; hashes: string[] }> {
  const hashes = Array.from({ length: count }, randomHash);
  await inBatches(hashes, async (hash) => {
    const response = await retryWhileRateLimited(() =>
      request.post('/api/malicious-hashes', {
        data: { hash, description: HASH_DESCRIPTIONS.PERF_TEST },
      }),
    );
    expect(response.ok(), `add ${hash}`).toBe(true);
  });

  const endpointUuid = randomUUID();
  // hash-analyzer reloads its list asynchronously; report again until the scan sees all of it.
  await expect(async () => {
    await reportScan(request, { endpointUuid, hashes });
    await expect.poll(() => threatsTotal(request, endpointUuid)).toBe(count);
  }).toPass({ timeout: 120_000 });

  return { endpointUuid, hashes };
}

/** Removes the hashes `seedEndpointWithThreats` added; the seeded endpoint stays. */
export async function removeSeededHashes(
  request: APIRequestContext,
  hashes: string[],
): Promise<void> {
  await inBatches(hashes, (hash) => removeMaliciousHash(request, hash));
}

/** Threats found by the endpoint's last scan; 0 while the endpoint is not known yet. */
async function threatsTotal(request: APIRequestContext, endpointUuid: string): Promise<number> {
  const response = await request.get(`/api/endpoints/${endpointUuid}/threats?page=1&pageSize=1`);
  if (!response.ok()) {
    return 0;
  }
  const page = (await response.json()) as { total: number };
  return page.total;
}

async function inBatches<T>(items: T[], run: (item: T) => Promise<unknown>): Promise<void> {
  for (let start = 0; start < items.length; start += SEED_BATCH_SIZE) {
    const batch = items.slice(start, start + SEED_BATCH_SIZE);
    await Promise.all(batch.map(run));
  }
}
