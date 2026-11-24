import {
  keepPreviousData,
  type QueryFilters,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { EndpointQuery, EndpointSummary, Page, PageQuery } from '@window/contracts';
import { ApiError, RequestTimeoutError } from '../../shared/api/http';
import { shorten } from '../../shared/format';
import { useNotify } from '../../shared/notifications/useNotify';
import { fetchEndpoints, fetchThreats, requestScan } from './api';

export const endpointKeys = {
  all: ['endpoints'] as const,
  list: (query: EndpointQuery) => [...endpointKeys.all, 'list', query] as const,
  threats: (uuid: string, query: PageQuery) =>
    [...endpointKeys.all, uuid, 'threats', query] as const,
};

export function useEndpoints(query: EndpointQuery) {
  return useQuery({
    queryKey: endpointKeys.list(query),
    queryFn: ({ signal }) => fetchEndpoints(query, signal),
    // Keeps the current rows on screen while the next page or sort order loads.
    placeholderData: keepPreviousData,
  });
}

export function useThreats(endpointUuid: string, query: PageQuery) {
  return useQuery({
    queryKey: endpointKeys.threats(endpointUuid, query),
    queryFn: ({ signal }) => fetchThreats(endpointUuid, query, signal),
    placeholderData: keepPreviousData,
  });
}

/**
 * Requests a scan and tells the user how it went. The messages are here, not in `mutate`'s
 * callbacks: TanStack runs those only for the latest call, so a second quick request would
 * swallow the first one's message.
 */
export function useRequestScan() {
  const queryClient = useQueryClient();
  const notify = useNotify();
  return useMutation({
    mutationFn: (endpoint: EndpointSummary) => requestScan(endpoint.uuid),
    onSuccess: async ({ alreadyPending }, endpoint) => {
      const name = shorten(endpoint.uuid);
      notify(
        alreadyPending
          ? `A scan is already waiting for ${name}.`
          : endpoint.connected
            ? `Scan sent to ${name}; waiting for it to answer.`
            : `Scan queued for ${name}; the endpoint is offline, it is sent when it connects.`,
        alreadyPending ? 'info' : 'success',
      );
      // Shows the scan as pending right away; the next refresh brings the server's time. A refresh
      // already in flight started before the request and would undo this, so it is cancelled. Only
      // lists with data, the ones updated here: a first load (a page or sort just chosen) goes on.
      const lists: QueryFilters = {
        queryKey: [...endpointKeys.all, 'list'],
        predicate: (query) => query.state.data !== undefined,
      };
      await queryClient.cancelQueries(lists);
      const requestedAt = new Date().toISOString();
      queryClient.setQueriesData<Page<EndpointSummary>>(
        lists,
        (page) =>
          page && {
            ...page,
            items: page.items.map((item) =>
              item.uuid === endpoint.uuid
                ? { ...item, scanRequestedAt: item.scanRequestedAt ?? requestedAt }
                : item,
            ),
          },
      );
    },
    onError: (error, endpoint) =>
      notify(
        `Could not request a scan for ${shorten(endpoint.uuid)}: ${scanFailure(error)}.`,
        'error',
      ),
  });
}

/** Why a scan request failed, in words the user can act on. */
function scanFailure(error: Error): string {
  if (error instanceof RequestTimeoutError) {
    return `${error.message}; the scan may still be requested, refresh to see`;
  }
  if (!(error instanceof ApiError)) {
    return 'the Window server is unreachable';
  }
  if (error.status === 502 || error.status === 503 || error.status === 504) {
    return 'the scan service is unavailable, try again shortly';
  }
  if (error.status >= 500) {
    return `the server failed (${error.status})`;
  }
  return error.message;
}
