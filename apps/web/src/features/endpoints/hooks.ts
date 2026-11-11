import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { EndpointSummary, Page } from '@window/contracts';
import {
  fetchEndpoints,
  fetchThreats,
  requestScan,
  type EndpointQuery,
  type PageQuery,
} from './api';

export const endpointKeys = {
  all: ['endpoints'] as const,
  list: (query: EndpointQuery) => [...endpointKeys.all, 'list', query] as const,
  threats: (uuid: string, query: PageQuery) =>
    [...endpointKeys.all, uuid, 'threats', query] as const,
};

export function useEndpoints(query: EndpointQuery) {
  return useQuery({
    queryKey: endpointKeys.list(query),
    queryFn: () => fetchEndpoints(query),
    // Keeps the current rows on screen while the next page or sort order loads.
    placeholderData: keepPreviousData,
  });
}

export function useThreats(endpointUuid: string, query: PageQuery) {
  return useQuery({
    queryKey: endpointKeys.threats(endpointUuid, query),
    queryFn: () => fetchThreats(endpointUuid, query),
    placeholderData: keepPreviousData,
  });
}

export function useRequestScan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: requestScan,
    // Shows the scan as pending right away; the next refresh brings the server's time.
    onSuccess: (_, uuid) => {
      const requestedAt = new Date().toISOString();
      queryClient.setQueriesData<Page<EndpointSummary>>(
        { queryKey: [...endpointKeys.all, 'list'] },
        (page) =>
          page && {
            ...page,
            items: page.items.map((item) =>
              item.uuid === uuid
                ? { ...item, scanRequestedAt: item.scanRequestedAt ?? requestedAt }
                : item,
            ),
          },
      );
    },
  });
}
