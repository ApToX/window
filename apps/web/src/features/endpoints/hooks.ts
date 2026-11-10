import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { fetchEndpoints, fetchThreats, requestScan, type EndpointQuery } from './api';

export const endpointKeys = {
  all: ['endpoints'] as const,
  list: (query: EndpointQuery) => [...endpointKeys.all, 'list', query] as const,
  threats: (uuid: string) => [...endpointKeys.all, uuid, 'threats'] as const,
};

export function useEndpoints(query: EndpointQuery) {
  return useQuery({
    queryKey: endpointKeys.list(query),
    queryFn: () => fetchEndpoints(query),
    // Keeps the current rows on screen while the next page or sort order loads.
    placeholderData: keepPreviousData,
  });
}

export function useThreats(endpointUuid: string) {
  return useQuery({
    queryKey: endpointKeys.threats(endpointUuid),
    queryFn: () => fetchThreats(endpointUuid),
  });
}

export function useRequestScan() {
  return useMutation({ mutationFn: requestScan });
}
