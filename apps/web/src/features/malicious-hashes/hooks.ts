import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { PageQuery } from '@window/contracts';
import { useEffect, useRef } from 'react';
import { useNotify } from '../../shared/notifications/useNotify';
import { addMaliciousHash, fetchMaliciousHashes, removeMaliciousHash } from './api';

export const maliciousHashKeys = {
  all: ['malicious-hashes'] as const,
  list: (query: PageQuery) => [...maliciousHashKeys.all, 'list', query] as const,
};

export function useMaliciousHashes(query: PageQuery) {
  return useQuery({
    queryKey: maliciousHashKeys.list(query),
    queryFn: ({ signal }) => fetchMaliciousHashes(query, signal),
    placeholderData: keepPreviousData,
  });
}

// Messages are in the hooks' own callbacks, which run even after the dialog that started the
// request has closed; `mutate`'s callbacks are dropped once its component unmounts.

/** Adds a hash. A failure is shown by the form; once the form has closed, as a message instead. */
export function useAddMaliciousHash() {
  const queryClient = useQueryClient();
  const notify = useNotify();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useMutation({
    mutationFn: addMaliciousHash,
    onSuccess: () => {
      notify('Hash added to the malicious list. New scans are checked against it.');
      return queryClient.invalidateQueries({ queryKey: maliciousHashKeys.all });
    },
    onError: (error) => {
      if (!mounted.current) {
        notify(`Could not add the hash: ${error.message}`, 'error');
      }
    },
  });
}

export function useRemoveMaliciousHash() {
  const queryClient = useQueryClient();
  const notify = useNotify();
  return useMutation({
    mutationFn: removeMaliciousHash,
    onSuccess: () => {
      notify('Hash removed from the malicious list.');
      return queryClient.invalidateQueries({ queryKey: maliciousHashKeys.all });
    },
    onError: (error) => notify(`Could not remove the hash: ${error.message}`, 'error'),
  });
}
