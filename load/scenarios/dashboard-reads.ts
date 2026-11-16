import { sleep } from 'k6';
import type { EndpointQuery, EndpointSortField, SortDirection } from '@window/contracts';
import { lastScanThreats, listEndpoints } from '../helpers/api-client.ts';
import { pickRandom, thinkTimeSeconds } from '../helpers/test-data.ts';

const PAGE_SIZE = 20;
const THREATS_PAGE_SIZE = 25;

/** Sorts people click; `state` and `threatsCount` are computed per row, the costly ones. */
const SORTS: { sortBy: EndpointSortField; sortDir: SortDirection }[] = [
  { sortBy: 'state', sortDir: 'asc' },
  { sortBy: 'threatsCount', sortDir: 'desc' },
  { sortBy: 'nextExpectedAt', sortDir: 'asc' },
  { sortBy: 'uuid', sortDir: 'asc' },
];

/**
 * A person on the Endpoints page: the default list, then another sort, then another page, then the
 * threats of an endpoint that has some, with a pause between clicks.
 */
export function dashboardReads(): void {
  const defaultQuery: EndpointQuery = {
    page: 1,
    pageSize: PAGE_SIZE,
    sortBy: 'lastSeenAt',
    sortDir: 'desc',
  };
  const firstPage = listEndpoints(defaultQuery);
  sleep(thinkTimeSeconds());

  const sortedQuery: EndpointQuery = { ...defaultQuery, ...pickRandom(SORTS) };
  listEndpoints(sortedQuery);
  sleep(thinkTimeSeconds());

  if (firstPage && firstPage.total > PAGE_SIZE) {
    const lastPage = Math.ceil(firstPage.total / PAGE_SIZE);
    const randomPage = 1 + Math.floor(Math.random() * lastPage);
    listEndpoints({ ...sortedQuery, page: randomPage });
    sleep(thinkTimeSeconds());
  }

  const endpointWithThreats = firstPage?.items.find((endpoint) => (endpoint.threatsCount ?? 0) > 0);
  if (endpointWithThreats) {
    lastScanThreats(endpointWithThreats.uuid, { page: 1, pageSize: THREATS_PAGE_SIZE });
    sleep(thinkTimeSeconds());
  }
}
