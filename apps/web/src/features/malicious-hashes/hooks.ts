import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PageQuery } from '@window/contracts';
import { addMaliciousHash, fetchMaliciousHashes, removeMaliciousHash } from './api';

export const maliciousHashKeys = {
  all: ['malicious-hashes'] as const,
  list: (query: PageQuery) => [...maliciousHashKeys.all, 'list', query] as const,
};

export function useMaliciousHashes(query: PageQuery) {
  return useQuery({
    queryKey: maliciousHashKeys.list(query),
    queryFn: () => fetchMaliciousHashes(query),
    placeholderData: keepPreviousData,
  });
}

export function useAddMaliciousHash() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: addMaliciousHash,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: maliciousHashKeys.all }),
  });
}

export function useRemoveMaliciousHash() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: removeMaliciousHash,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: maliciousHashKeys.all }),
  });
}
