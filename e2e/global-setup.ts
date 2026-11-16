import type { FullConfig } from '@playwright/test';
import type { EndpointSummary, Page } from '@window/contracts';
import { BASE_URL } from './object-repository/test-data/urls';

/** Rows on the Endpoints page; tests look for their endpoint on the first page, newest first. */
const FIRST_PAGE = 20;

/** Fails fast, with a hint, when the stack is not running. */
export default async function globalSetup(config: FullConfig): Promise<void> {
  const baseURL = config.projects[0]?.use.baseURL ?? BASE_URL;
  try {
    const response = await fetch(new URL('/api/health/live', baseURL));
    if (!response.ok) {
      throw new Error(`status ${response.status}`);
    }
  } catch (error) {
    throw new Error(
      `Window is not reachable at ${baseURL} (${String(error)}). ` +
        'Start it with `docker compose up -d --build` before running the E2E tests.',
    );
  }
  await warnIfBusy(baseURL);
}

/**
 * Tests find a new endpoint on the first page (last seen, newest first). Other traffic on a shared
 * stack can push it to page 2 and make tests flaky, so a busy stack is reported up front.
 */
async function warnIfBusy(baseURL: string): Promise<void> {
  const url = new URL('/api/endpoints?pageSize=100&sortBy=lastSeenAt&sortDir=desc', baseURL);
  const response = await fetch(url).catch(() => undefined);
  if (!response?.ok) {
    // Only a hint: the tests themselves report a broken endpoint list.
    console.warn(`Could not check how busy the stack is (${response?.status ?? 'unreachable'})`);
    return;
  }
  // Typed by the gateway's contract (the same Page<EndpointSummary> the UI reads).
  const page = (await response.json()) as Page<EndpointSummary>;
  const recent = page.items.filter(
    (endpoint) => Date.now() - Date.parse(endpoint.lastSeenAt) < 30_000,
  ).length;
  if (recent >= FIRST_PAGE / 2) {
    console.warn(
      `${recent} endpoints were seen in the last 30 s. A test's endpoint may fall off the first ` +
        'page and time out: stop the simulator (`docker compose --profile simulator stop`) or ' +
        'other load on this stack.',
    );
  }
}
